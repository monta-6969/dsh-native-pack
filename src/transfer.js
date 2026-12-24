/**
 * Host half of "carry this conversation into another mode".
 *
 * ## What it does
 *
 * Given a Session and an agent-preset id, this route publishes a **new**
 * Session that inherits the source conversation verbatim up to its latest
 * completed turn, and that runs the requested preset from its very first turn.
 * The browser half then opens that Session, so the person continues the same
 * conversation with a different set of capabilities: different tools, different
 * planted prompt sections, different isolation groups.
 *
 * ## Why a new Session and not a preset switch
 *
 * The shipped preset registry switches a Session's preset only while the
 * Session is blank (`agent-preset/locked` past the first turn), because a
 * composition decides the tool schemas and prompt sections the model sees and
 * a mid-conversation change would rewrite history that was already model-visible.
 * Carrying the exact log into a fresh Session keeps every earlier turn true to
 * the composition that produced it, and still gives the next turn the new one.
 * The prompt cache is intentionally invalidated by that boundary.
 *
 * ## Carrying a conversation into its own mode
 *
 * The same route serves the "apply my edited composition" case: converting a
 * Session into the mode it already records carries the conversation into a new
 * Session that composes that mode's **current** revision. The in-place switch
 * cannot do this (it locks at the first turn, by design), so re-entering the
 * same mode is the supported way to pick up new prompt sections, new tools, or
 * new arguments without losing the conversation.
 *
 * ## Carrying the child-route authorization
 *
 * The Host authorizes explicit child provider/model routes by recording
 * `subagent/model-selection-policy` in a Session's log, and it records that
 * policy only for a **blank** top-level Session, or by inheriting a live
 * parent's policy for a subagent child. A carried Session is top-level but
 * seeded, so it is skipped by both rules.
 *
 * A policy inside the copied prefix is **not** inherited verbatim: the fold
 * takes the first policy event, so a stale record would silently outlive the
 * person turning the setting off. Instead the carried seed's policy event is
 * rewritten to what a fresh Session would receive right now — the current
 * opt-in routes — and when the opt-in is off, to the session's own default
 * route, which is exactly the authorization a Session without a policy has.
 * This also keeps a converted Session from carrying a wider authorization than
 * the person currently grants. A source with no policy gets the current one
 * appended after creation, like a new Session.
 *
 * ## Shape of the carried Session
 *
 * This is the shipped fork shape, not a summary:
 *
 *   - the inherited events are the source's own events, by identity;
 *   - `session/end-seed` with `{ inherited: true }` marks the cut, so the child
 *     owns the boundary instead of pretending it wrote that history;
 *   - an open tail turn is balanced first with synthetic error tool results,
 *     then `step/end`, then `turn/end` (reason `forked`), so the next request
 *     carries no dangling assistant tool calls.
 *
 * A create that fails after the persistence layer already stored the seed leaves
 * a stored Session with no live Agent. The failure path archives that Session so
 * it cannot show up as an unusable row (and the next retry cannot look like a
 * duplicate).
 *
 * @module dsh-native-pack/transfer
 */

import { randomUUID } from 'node:crypto'
import { latestCompletedPrefixBoundary } from './transfer/boundary.js'
import { buildForkSeed } from './transfer/fork-seed.js'
import { installModelSelection } from './transfer/model-selection.js'
import { DEFAULT_TITLE_MAX_BYTES, normalizeSessionTitle } from './transfer/title.js'

/** Plugin row name. */
export const name = 'session-preset-transfer'

/** The route needs Connection to register an authenticated browser route. */
export const inject = ['connection']

/** One route, two methods: `GET` reads the mode roster, `POST` carries a conversation. */
const ROUTE = '/api/session.convert-mode'

/** Hard ceiling for the request body; the browser sends a few dozen bytes. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * JSON response helper.
 * @param {unknown} value - body.
 * @param {number} [status] - HTTP status.
 * @returns {Response} the response.
 */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Readable message from an unknown rejection.
 * @param {unknown} error - the value.
 * @returns {string} the message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Identify session-query's "not found" failure by its stable machine code.
 * @param {unknown} error - an arbitrary rejection.
 * @returns {boolean} whether the Session is absent.
 */
function isSessionNotFound(error) {
  return typeof error === 'object' && error !== null && error.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
}

/**
 * Route fallback the new Agent starts on: the configured default model.
 *
 * Exposed as getters, exactly like the shipped Session controller, so the Agent
 * follows later default changes until its own selection is recorded.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {object | undefined} agent options, or undefined without the service.
 */
function defaultAgentOptions(ctx) {
  const defaults = ctx.get('agentDefaultModel')
  if (defaults === undefined) return undefined
  return {
    get provider() { return defaults.currentSelection().provider },
    get model() { return defaults.currentSelection().model },
    get reasoningEffort() { return defaults.currentSelection().reasoningEffort },
  }
}

/**
 * The one route a Session without any policy may still select explicitly.
 *
 * The Host's own default is "the parent route" (no policy); a policy that names
 * exactly this route therefore authorizes the same thing and nothing more.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {{provider: string, model: string}[] | undefined} a one-route policy.
 */
function defaultRouteOf(ctx) {
  try {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (typeof selection?.provider === 'string' && selection.provider !== ''
      && typeof selection?.model === 'string' && selection.model !== '') {
      return [{ provider: selection.provider, model: selection.model }]
    }
  } catch {
    /* no default model service: the caller refuses rather than guessing */
  }
  return undefined
}

/**
 * Header of one Session, live or stored, without making it live.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} id - Session identity.
 * @returns {Promise<object | undefined>} the header, when it exists.
 */
async function headerOf(ctx, id) {
  try {
    const live = ctx.get('sessions')?.get?.(id)
    if (live?.header !== undefined) return live.header
    const stat = await ctx.get('sessionPersistence')?.stat?.(id)
    return stat?.header
  } catch {
    return undefined
  }
}

/**
 * Place the carried Session in the source's Workspace so it appears beside the
 * conversation it came from instead of Ungrouped.
 *
 * A delegated child does not belong to a Workspace itself; walk its
 * `parentSession` chain until a Workspace names an ancestor (bounded, so a
 * malformed lineage cannot loop forever). Grouping is a convenience: a
 * Workspace that refuses the child (a Session without a directory, a Workspace
 * being edited) never fails the conversion.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sourceId - Session the context came from.
 * @param {string} childId - carried Session.
 * @returns {Promise<void>} completion, always.
 */
async function attachToSourceWorkspace(ctx, sourceId, childId) {
  const registry = ctx.get('workspaceRegistry')
  if (registry === undefined) return
  try {
    const workspaces = registry.list()
    const holder = (id) => workspaces.find((candidate) => candidate.sessionIds.includes(id))
    let workspace = holder(sourceId)
    let ancestor = sourceId
    for (let hop = 0; workspace === undefined && hop < 8; hop += 1) {
      const header = await headerOf(ctx, ancestor)
      const parent = header?.parentSession
      if (typeof parent !== 'string' || parent === '') break
      ancestor = parent
      workspace = holder(ancestor)
    }
    if (workspace !== undefined) await workspace.attachSession(childId)
  } catch {
    /* an ungrouped carried Session is still fully usable */
  }
}

/**
 * The last title recorded inside the inherited prefix.
 *
 * Only events the child actually inherits may name it: a title appended to the
 * source's open turn after the cut describes content the child does not carry.
 * @param {readonly {type: string, data: any}[]} events - the source prefix through the cut.
 * @returns {string | null} the recorded title, or null when the prefix records none.
 */
function recordedTitleOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title.trim() !== '') return title.trim()
  }
  return null
}

/** How much of the source title a carried title keeps before the mode suffix. */
const CARRIED_TITLE_BASE_CHARS = 48

/** Word that marks a carried title as the same composition applied again. */
const RELOAD_MARK = 'reload'

/** Base used when the source conversation never recorded a title. */
const UNTITLED_TITLE_BASE = '对话'

/**
 * The mode the inherited prefix records as its latest selection.
 *
 * The projection, the header badge, and a cold resume all fold the same
 * `agent-preset/selected` event this reads, so the answer here is the mode the
 * source prefix is really recorded as — which is how a re-application of that
 * same mode is told apart from a mode change. A selection appended after the
 * cut is not inherited and must not decide whether the child is a reload.
 * @param {readonly {type: string, data: any}[]} events - the source prefix through the cut.
 * @param {string | undefined} headerPreset - mode named by the log header.
 * @returns {string | undefined} the recorded mode, when the prefix or header names one.
 */
function recordedPresetOf(events, headerPreset) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'agent-preset/selected') continue
    const preset = event.data?.agentPreset
    if (typeof preset === 'string' && preset !== '') return preset
  }
  return typeof headerPreset === 'string' && headerPreset !== '' ? headerPreset : undefined
}

/**
 * Event that (for older Hosts) authorized explicit child provider/model routes
 * in one Session.
 *
 * 0.2.2-rc.5 起子代理选型改为「每次调用现读当前 Host 设置」，0.3.0 的 Host 既不写也
 * 不读这条记录（事件类型仍登记在案，写入合法）。这里仍然写它，是为了让**旧版**
 * Host 读到的授权和新会话一致；新版 Host 直接看设置，二者结论相同。
 */
const MODEL_SELECTION_POLICY_EVENT = 'subagent/model-selection-policy'

/**
 * Copy a route list into the exact shape the policy event requires.
 *
 * The Host rejects duplicates and empty ids, and its projection rejects an
 * empty list, so nothing is recorded unless at least one usable route survives.
 * @param {unknown} value - candidate routes from a log or from a setting.
 * @returns {{provider: string, model: string}[] | undefined} exact routes, or undefined when unusable.
 */
function carriedRoutes(value) {
  if (!Array.isArray(value)) return undefined
  const seen = new Set()
  const routes = []
  for (const candidate of value) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const provider = candidate.provider
    const model = candidate.model
    if (typeof provider !== 'string' || typeof model !== 'string' || provider === '' || model === '') continue
    const key = `${provider}\u0000${model}`
    if (seen.has(key)) continue
    seen.add(key)
    routes.push({ provider, model })
  }
  return routes.length === 0 ? undefined : routes
}

/**
 * The child-route authorization the carried conversation already holds.
 *
 * The copied prefix keeps every log-only event, so a policy recorded inside the
 * seed's range is inherited by identity and the child's fold already honors it.
 * The caller therefore rewrites it instead of appending a second event (the
 * fold takes the **first** policy and would ignore the later one).
 * @param {readonly {type: string, data: any}[]} events - the copied source prefix.
 * @returns {{provider: string, model: string}[] | undefined} recorded routes, when the prefix names them.
 */
function recordedRoutesOf(events) {
  for (const event of events) {
    if (event?.type !== MODEL_SELECTION_POLICY_EVENT) continue
    return carriedRoutes(event.data?.allowedModels)
  }
  return undefined
}

/**
 * The routes a fresh top-level Session would be authorized for right now.
 *
 * The Host records this policy for every blank top-level Session and skips
 * seeded ones, which is exactly why a carried Session needs this route to write
 * it: without a record, explicit child selection is limited to the parent route
 * and any other provider/model is refused.
 *
 * Since 0.2.2-rc.5 the subagent model selection is a live Host setting read at
 * every call: the service answers `allowedRoutes()` (undefined while the opt-in
 * is off) instead of a per-call `current()` snapshot, so the carried Session
 * receives what a fresh one would right now.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {{provider: string, model: string}[] | undefined} the opt-in routes, when the setting is on.
 */
function configuredRoutes(ctx) {
  const settings = ctx.get('subagentModelSelection')
  if (settings === undefined) return undefined
  try {
    if (typeof settings.allowedRoutes === 'function') return carriedRoutes(settings.allowedRoutes())
    if (typeof settings.current === 'function') {
      const current = settings.current()
      return current?.enabled === true ? carriedRoutes(current.allowedModels) : undefined
    }
    const enabled = readConfigValue(settings.config?.enabled)
    return enabled === true ? carriedRoutes(readConfigValue(settings.config?.allowedModels)) : undefined
  } catch {
    /* an inconsistent opt-in authorizes nothing, exactly like the setting's own reader */
    return undefined
  }
}

/**
 * Read a Loader config value that may still be a live `Volatile` cell.
 * @param {unknown} value - the config entry.
 * @returns {unknown} its current value.
 */
function readConfigValue(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

/**
 * Decide what the carried Session's child-route policy must say.
 *
 * The seed is mutable here; rewriting a policy event in place (same seq, same
 * time, new route list) keeps the seed contiguous, which the Session store
 * requires, and the fold sees the rewritten first policy. Dropping the event is
 * not an option: seqs must stay contiguous and every later event would have to
 * be renumbered.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {object[]} seed - seed events, mutated in place.
 * @param {readonly object[]} prefix - copied source prefix (for the recorded policy).
 * @returns {{ appendRoutes?: {provider: string, model: string}[], effectiveCount: number | null, error?: string }} the plan.
 */
function planPolicy(ctx, seed, prefix) {
  const configured = configuredRoutes(ctx)
  const indexes = []
  for (let index = 0; index < seed.length; index += 1) {
    if (seed[index]?.type === MODEL_SELECTION_POLICY_EVENT) indexes.push(index)
  }
  if (indexes.length === 0) {
    return { appendRoutes: configured, effectiveCount: configured === undefined ? null : configured.length }
  }
  const inherited = recordedRoutesOf(prefix)
  // A fresh Session gets the current opt-in. With the opt-in off, the Host's
  // default authorization (the Session's own route) is the equivalent record.
  const target = configured ?? defaultRouteOf(ctx)
  if (target === undefined) {
    return {
      effectiveCount: inherited?.length ?? null,
      error: 'the source conversation carries a child-route authorization, but this deployment has no current opt-in and no default model route to re-record it with',
    }
  }
  for (const index of indexes) {
    seed[index] = { ...seed[index], data: { allowedModels: target } }
  }
  return { effectiveCount: target.length }
}

/**
 * Split a trailing reload marker off a title.
 *
 * The marker is `（<label> · reload）` for the first re-application and
 * `（<label> · reload <n>）` afterwards. Recognizing it lets the next Session
 * in the chain continue the count instead of stacking a second suffix onto a
 * title that already carries one.
 *
 * The marker is found from the end, not with a parenthesis regex: a mode name
 * may itself contain full-width parentheses (`复合（子代理）`), and a regex that
 * refuses nested parentheses would stop recognizing the marker and stack
 * `（复合（子代理） · reload）（复合（子代理） · reload）` on every reload.
 * @param {string} title - source title.
 * @param {string} stem - marker text without parentheses or count.
 * @returns {{ base: string, count: number }} the title without its marker and how often it was reloaded.
 */
function splitReloadMarker(title, stem) {
  if (!title.endsWith('）')) return { base: title, count: 0 }
  // Try every full-width opening parenthesis from the right: the mode label
  // itself may contain one (`复合（子代理）`), and the marker's own opening
  // parenthesis is not necessarily the last one in the string.
  let open = title.lastIndexOf('（')
  while (open >= 0) {
    const inner = title.slice(open + 1, -1)
    if (inner === stem) return { base: title.slice(0, open), count: 1 }
    const numbered = /^(.+) (\d+)$/.exec(inner)
    if (numbered !== null && numbered[1] === stem) return { base: title.slice(0, open), count: Number(numbered[2]) }
    open = title.lastIndexOf('（', open - 1)
  }
  return { base: title, count: 0 }
}

/**
 * Name a carried Session after its source conversation and its new mode.
 *
 * A mode change is marked with the mode's own name. Re-applying the mode the
 * conversation already runs is marked as a reload, and repeated reloads of the
 * same chain continue that count, so no two Sessions in one chain share a name.
 * An untitled source still gets a distinguishable name instead of an anonymous
 * row in the sidebar.
 * @param {string | null} sourceTitle - title recorded by the source log.
 * @param {string} label - display name of the target mode.
 * @param {boolean} reload - whether the target is the source's own mode.
 * @returns {string} the carried title.
 */
function carriedTitle(sourceTitle, label, reload, maxBytes = DEFAULT_TITLE_MAX_BYTES) {
  const stem = `${label} · ${RELOAD_MARK}`
  const split = reload
    ? splitReloadMarker(sourceTitle ?? UNTITLED_TITLE_BASE, stem)
    : { base: sourceTitle ?? UNTITLED_TITLE_BASE, count: 0 }
  const suffix = `（${reload ? (split.count === 0 ? stem : `${stem} ${split.count + 1}`) : label}）`
  const characters = [...split.base]
  const capped = characters.length > CARRIED_TITLE_BASE_CHARS
    ? `${characters.slice(0, CARRIED_TITLE_BASE_CHARS).join('')}…`
    : split.base
  // Reserve the suffix's bytes before truncating: cutting the final title at
  // the service's byte budget from the end would eat the very mode label the
  // suffix exists to show.
  const budget = Math.max(1, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let base = capped
  if (Buffer.byteLength(base, 'utf8') > budget) {
    const ellipsis = '…'
    const room = Math.max(0, budget - Buffer.byteLength(ellipsis, 'utf8'))
    let used = 0
    let out = ''
    for (const character of characters) {
      const bytes = Buffer.byteLength(character, 'utf8')
      if (used + bytes > room) break
      out += character
      used += bytes
    }
    base = `${out}${ellipsis}`
  }
  return `${base}${suffix}`
}

/**
 * Display name of one mode, straight from the roster.
 * @param {any} presets - agent-preset registry.
 * @param {string} id - mode identity.
 * @returns {Promise<string>} the declared name, or the identity when unnamed.
 */
async function presetLabel(presets, id) {
  try {
    const row = (await presets.list()).find(candidate => candidate.id === id)
    return typeof row?.name === 'string' && row.name !== '' ? row.name : id
  } catch {
    return id
  }
}

/**
 * Make the carried Session's own record agree with the Agent that runs it.
 *
 * The carried log ends with the source's `agent-preset/selected`, so the last
 * selection event still names the source mode. Every projection — the header
 * badge, the menu's "current" marker, and every cold read after a restart —
 * folds that event, so without a record of its own the new Session would claim
 * the old mode forever while its Agent actually runs the requested one. The
 * record appended here is that claim's source of truth, written after the seed
 * marker so it wins the fold.
 *
 * Naming is the same kind of record: the child is named after the conversation
 * it continues plus the mode it now runs, so the pair is distinguishable in
 * the list. Both writes are reported, never thrown: the Session is already
 * durable, and the browser shows a warning when a write did not land.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {any} agent - the created Agent, when the factory returned one.
 * @param {string} label - display name of the target mode.
 * @param {string} presetId - target mode identity.
 * @param {string | null} sourceTitle - title recorded by the source log.
 * @param {boolean} reload - whether the target is the source's own mode.
 * @param {{provider: string, model: string}[] | undefined} allowedModels - child routes to append, when the seed carries none.
 * @returns {Promise<{ modeRecorded: boolean, title: string | null, modelSelection?: number, warning?: string, titleError?: string }>} what landed.
 */
async function brandCarried(ctx, agent, label, presetId, sourceTitle, reload, allowedModels) {
  const session = agent?.session
  const report = { modeRecorded: false, title: null }
  if (session === undefined || typeof session.append !== 'function') {
    report.warning = 'the new Session is not live in this Host, so its mode record was not written'
    return report
  }
  try {
    session.append('agent-preset/selected', { agentPreset: presetId })
    report.modeRecorded = true
  } catch (error) {
    report.warning = `cannot record mode "${presetId}" in the new Session: ${messageOf(error)}`
  }
  if (allowedModels !== undefined) {
    try {
      session.append(MODEL_SELECTION_POLICY_EVENT, { allowedModels })
      report.modelSelection = allowedModels.length
    } catch (error) {
      const detail = `cannot record the child-route authorization in the new Session: ${messageOf(error)}`
      report.warning = report.warning === undefined ? detail : `${report.warning}; ${detail}`
    }
  }
  const titles = ctx.get('sessionTitle')
  const configuredBytes = titles?.config?.maxTitleBytes
  const maxTitleBytes = Number.isInteger(configuredBytes) && configuredBytes > 0
    ? configuredBytes
    : DEFAULT_TITLE_MAX_BYTES
  // The service's rename() normalizes too; normalizing here covers the direct
  // append fallback, which would otherwise write an unbounded raw title.
  const title = normalizeSessionTitle(carriedTitle(sourceTitle, label, reload, maxTitleBytes), maxTitleBytes)
  if (title === '') return report
  const writeTitle = () => {
    if (titles !== undefined && typeof titles.rename === 'function') {
      titles.rename(session, title)
      return
    }
    session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  }
  try {
    writeTitle()
    report.title = title
  } catch (error) {
    // The service refuses a Session it does not consider live; the log write is
    // the same record and needs nothing but the Session handle.
    try {
      session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
      report.title = title
    } catch {
      report.titleError = messageOf(error)
    }
  }
  return report
}

/**
 * Read the mode roster for the menu, in the roster's own declared order.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {Promise<Response>} presets with display names and activation state.
 */
async function listPresets(ctx) {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    return json({ presets: [], defaultId: null, unavailable: 'this deployment composes no agent preset roster' })
  }
  try {
    const defaultId = presets.defaultId
    const rows = await presets.list()
    return json({
      defaultId,
      presets: rows.map(row => ({
        id: row.id,
        name: row.name ?? row.id,
        description: row.description ?? null,
        broken: row.broken ?? null,
        isDefault: row.id === defaultId,
      })),
    })
  } catch (error) {
    return json({ error: `cannot read the mode roster: ${messageOf(error)}` }, 500)
  }
}

/**
 * Remove the stored shell of a creation that failed before the Agent was live.
 *
 * `sessionData.create` persists the seed before the Agent is live; a failing
 * `agents.createFromData` (a preset that cannot mount) leaves a stored Session
 * with no Agent. The session persistence contract has no delete, so the closest
 * durable state is "archived": the row leaves the normal list, the person can
 * still find it with an archive manager, and a retry creates a clean identity.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {string} sessionId - the half-written Session.
 * @returns {Promise<boolean>} whether the archive was written.
 */
async function archiveHalfWritten(ctx, sessionId) {
  try {
    const live = ctx.get('agents')?.get?.(sessionId)
    if (live !== undefined) return false
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.archiveSession !== 'function') return false
    await registry.archiveSession(sessionId, { stopActivity: true })
    return true
  } catch {
    return false
  }
}

/**
 * Carry one conversation into another mode.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {Request} request - authenticated request carrying `{ sessionId, agentPreset }`.
 * @returns {Promise<Response>} the carried Session identity, or a status explaining the refusal.
 */
async function convert(ctx, request) {
  const declared = request.headers.get('content-length')
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return json({ error: 'request body too large' }, 413)
  let body
  try {
    body = await request.json()
  } catch {
    return json({ error: 'invalid JSON body' }, 400)
  }
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  const requested = typeof body?.agentPreset === 'string' ? body.agentPreset.trim() : ''
  if (sessionId === '') return json({ error: 'missing sessionId' }, 400)
  if (requested === '') return json({ error: 'missing agentPreset' }, 400)

  const presets = ctx.get('agentPresets')
  if (presets === undefined) return json({ error: 'this deployment composes no agent preset roster' }, 503)
  const sessionQuery = ctx.get('sessionQuery')
  if (sessionQuery === undefined) return json({ error: 'missing session-query service' }, 500)
  const agents = ctx.get('agents')
  if (agents === undefined) return json({ error: 'missing agent service' }, 500)
  const sessionData = ctx.get('sessionData')
  if (sessionData === undefined) return json({ error: 'missing session-data service' }, 503)

  /* Resolve the target first: a refusal here has no side effect at all. */
  let target
  try {
    target = await presets.resolve(requested)
  } catch (error) {
    // The registry's own not-found code is the only refusal that means "no such
    // mode"; anything else is this deployment failing to compose it.
    const notFound = typeof error === 'object' && error !== null && error.code === 'agent-preset/not-found'
    return json({
      error: notFound
        ? `unknown mode "${requested}"`
        : `cannot resolve mode "${requested}": ${messageOf(error)}`,
    }, notFound ? 404 : 500)
  }
  if (target.broken !== undefined) {
    return json({ error: `mode "${target.id}" cannot be composed: ${target.broken}` }, 409)
  }

  let observation
  try {
    observation = await sessionQuery.observeSession(sessionId, {
      projectionMode: 'none',
      signal: request.signal,
    })
  } catch (error) {
    if (isSessionNotFound(error)) return json({ error: 'session not found' }, 404)
    return json({ error: `cannot read the conversation: ${messageOf(error)}` }, 500)
  }

  let childId
  let expectedEvents
  try {
    /*
     * A cold read appends in-memory `interrupted` closers after the stored log.
     * They are not part of the persisted conversation and must never enter the
     * seed, so select the cut from the stored prefix only. `persistedEventCount`
     * is present exactly on data the Session query opened for reading; a live
     * observation holds no synthetic closers and keeps every event.
     */
    const persisted = observation.persistedEventCount
    const events = typeof persisted === 'number'
      ? observation.events.slice(0, persisted)
      : observation.events
    const boundary = latestCompletedPrefixBoundary(events)
    if (boundary === undefined) {
      return json({ error: 'this conversation has no completed turn to carry over' }, 409)
    }
    const seed = buildForkSeed(events, boundary)
    expectedEvents = boundary + 1
    // Everything that decides the carried Session's identity — mode record,
    // title, policy — is read from the inherited prefix only. An open turn may
    // already have appended a title or a mode change that never enters the seed,
    // and inheriting it would name or label the child after content it lacks.
    const prefix = events.slice(0, boundary + 1)
    // A carried Session is top-level but seeded, which is exactly the shape the
    // Host's own recorder skips, so its policy is planned here before creation.
    const policy = planPolicy(ctx, seed, prefix)
    if (policy.error !== undefined) return json({ error: policy.error }, 409)
    childId = `session-${randomUUID()}`
    const cwd = observation.header.cwd
    const data = await sessionData.create(childId, {
      ...(cwd === undefined ? {} : { cwd }),
      isSeeded: true,
      agentPreset: target.id,
    }, {
      seed,
      inheritedEventCount: boundary + 1,
      signal: request.signal,
    })
    const created = await agents.createFromData(data, {
      // 0.3.0-rc.4 requires the construction mode; 0.4.0-alpha.1 ignores the
      // extra field and always starts from new data.
      mode: 'create',
      agentOptions: defaultAgentOptions(ctx),
      /* Compose the requested preset and the model-switch notice into the new
         Agent, before publication — the same setup the shipped session
         controller installs for a fresh Session. */
      setup: async (agentCtx) => {
        installModelSelection(agentCtx, () => randomUUID())
        await presets.mount(agentCtx, target.id)
      },
      signal: request.signal,
    })
    await attachToSourceWorkspace(ctx, sessionId, childId)
    // Same mode means the person is applying an edited composition to this
    // conversation: the carried Session is the only way to do that once the
    // conversation started, so it is allowed on purpose.
    const reload = recordedPresetOf(prefix, observation.header.agentPreset) === target.id
    const branded = await brandCarried(
      ctx,
      created?.agent,
      await presetLabel(presets, target.id),
      target.id,
      recordedTitleOf(prefix),
      reload,
      policy.appendRoutes,
    )
    return json({
      sessionId: childId,
      agentPreset: target.id,
      inheritedEvents: boundary + 1,
      reloaded: reload,
      ...branded,
      // When the policy was rewritten inside the seed there is no append to
      // report; otherwise report only what was actually recorded, so a failed
      // write does not claim an authorization the log does not carry.
      modelSelection: policy.appendRoutes !== undefined
        ? (branded.modelSelection ?? null)
        : (policy.effectiveCount ?? null),
    })
  } catch (error) {
    // The seed is already durable at this point; a half-written Session must
    // not remain as an unusable row (and must not look like a duplicate on the
    // next retry).
    const archived = childId === undefined ? false : await archiveHalfWritten(ctx, childId)
    return json({
      error: `cannot carry the conversation into mode "${target.id}": ${messageOf(error)}`,
      ...(childId === undefined ? {} : { sessionId: childId }),
      ...(archived ? { archived: true } : {}),
      ...(expectedEvents === undefined ? {} : { inheritedEvents: expectedEvents }),
    }, 500)
  } finally {
    observation[Symbol.dispose]?.()
  }
}

/**
 * Register the roster and conversion routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context carrying Connection.
 */
export function apply(ctx) {
  const connection = ctx.get('connection')
  if (connection === undefined) throw new Error('session-preset-transfer requires the connection service')
  const dispose = connection.fetch.register({
    path: ROUTE,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    fetch: request => (request.method === 'GET' ? listPresets(ctx) : convert(ctx, request)),
  })
  ctx.effect(() => () => dispose(), 'session-preset-transfer: route')
}
