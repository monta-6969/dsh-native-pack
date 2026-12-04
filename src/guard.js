/**
 * Keep sessions usable after a failed generation left an unusable payload on
 * the model-visible surface.
 *
 * ## What breaks
 *
 * A generation that dies mid-stream (a network drop, a timeout) ends the turn
 * with an error. The retry control on that turn continues the conversation by
 * sending the *continuation* prompt: a `user/message` whose content array is
 * empty. That is a legal durable record — `conversationContinuation` recognises
 * exactly this shape — but it is not a legal wire message:
 *
 * - a lenient gateway drops the turn,
 * - a strict gateway rejects the whole request with
 *   `messages: Validation error: message content cannot be empty`.
 *
 * The record stays on the surface, and the surface is the single source of
 * derived history, so *every* later request of that session carries the same
 * empty payload and fails the same way. One network drop therefore looks like a
 * permanently broken conversation.
 *
 * ## What this does
 *
 * Two repairs, one for durability and one for the request in flight:
 *
 * 1. **This step's request.** The empty retry payload is still an inbox message
 *    when `agent/pre-step` builds the request; it reaches the surface only
 *    after the step ends. The surface-only repair therefore fixed the *next*
 *    turn while the retry itself still went out empty and failed again. After
 *    `next()` resolves, every empty user message in the final message list is
 *    replaced with the placeholder, so the retry succeeds on its first attempt.
 * 2. **The surface, for every later request.** Before the step builds its
 *    request, the guard looks for empty user payloads on the current surface
 *    and replaces each one with a short placeholder, using the surface
 *    `replace` operation compaction already uses. The original event stays
 *    untouched in the log; the replacement shadows exactly that node, so
 *    replay, resume, fork, and every later request all see an acceptable
 *    message.
 *
 * Both repairs are durable/idempotent in their own domain: replacement nodes are
 * skipped on later steps, and a placeholder message is not empty, so a session
 * is repaired once and never chained.
 *
 * @module dsh-native-pack/guard
 */

import { findEmptyPayloads, repairEmptyPayloads } from './guard/repair.js'
import { guardMessageId, isEmptyUserPayload } from './guard/detect.js'

/** Placeholder the repaired node carries when the operator configures none. */
const DEFAULT_PLACEHOLDER = '(the retried prompt was empty; continue the previous task)'

/** @type {string} */
const name = 'empty-message-guard'

/**
 * Service names this plugin needs before it may activate.
 * `agents` is absent in compositions without a model loop; the guard then simply
 * never runs, which is the correct behavior.
 */
export const inject = ['agents']

/**
 * Plugin row configuration.
 *
 * @typedef {object} Config
 * @property {boolean} [enabled] - turn the guard off without uninstalling it.
 * @property {string} [placeholder] - text a repaired node carries.
 * @property {boolean} [logRepairs] - report each repair on the plugin logger.
 */

/**
 * Validate and normalize one row's config at activation.
 * @param {Config} config - raw row config.
 * @returns {{enabled: boolean, placeholder: string, logRepairs: boolean}}
 */
function resolveConfig(config) {
  const enabled = config.enabled ?? true
  if (typeof enabled !== 'boolean') throw new TypeError('empty-message-guard: `enabled` must be a boolean')

  const placeholder = config.placeholder ?? DEFAULT_PLACEHOLDER
  if (typeof placeholder !== 'string' || placeholder.trim().length === 0) {
    throw new TypeError('empty-message-guard: `placeholder` must be a non-empty string')
  }

  const logRepairs = config.logRepairs ?? true
  if (typeof logRepairs !== 'boolean') throw new TypeError('empty-message-guard: `logRepairs` must be a boolean')

  const unknown = Object.keys(config).filter(key => !['enabled', 'placeholder', 'logRepairs'].includes(key))
  if (unknown.length > 0) {
    throw new TypeError(`empty-message-guard: unknown config key(s) ${unknown.join(', ')}`)
  }

  return { enabled, placeholder, logRepairs }
}

/**
 * Build the message that stands in for one empty payload in this request.
 * @param {object} original - the empty user message.
 * @param {number} index - position in the final message list (identity salt).
 * @param {string} placeholder - text the replacement carries.
 * @returns {object} a complete user message.
 */
function replacementMessage(original, index, placeholder) {
  return {
    id: guardMessageId(original?.id, `live-${index}`),
    role: 'user',
    content: [{ type: 'text', text: placeholder }],
    source: {
      kind: 'empty-message-guard',
      form: 'wire-repair',
      ...(typeof original?.source?.kind === 'string' ? { shadowedSource: original.source.kind } : {}),
    },
  }
}

/**
 * Replace every empty user payload in one step's final message list.
 *
 * This is the repair that makes the failed turn's own retry succeed; the
 * surface repair alone cannot, because the retry's empty message is appended to
 * the log only after this step's request has already been built.
 * @param {readonly object[]} messages - the step's final model-visible messages.
 * @param {string} placeholder - text each replacement carries.
 * @returns {{messages: object[], repaired: number}} a new list and how many entries changed.
 */
export function repairMessages(messages, placeholder) {
  if (!Array.isArray(messages)) return { messages, repaired: 0 }
  let repaired = 0
  const next = messages.map((message, index) => {
    if (!isEmptyUserPayload(message)) return message
    repaired += 1
    return replacementMessage(message, index, placeholder)
  })
  return repaired === 0 ? { messages, repaired } : { messages: next, repaired }
}

/**
 * Install the guard.
 *
 * Registered on the plugin's own (unscoped) context, so it receives the
 * `agent/pre-step` event of every Agent composed under this profile.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Config} config - row config.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config ?? {})

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (!settings.enabled || decision?.kind === 'reject' || payload.signal?.aborted) return decision
    let surfaceRepaired = 0
    try {
      surfaceRepaired = repair(payload.agent, settings, ctx)
    } catch (error) {
      // A repair is a convenience: never fail the step because of it.
      ctx.logger?.warn?.('empty-message-guard: surface repair failed: %o', error)
    }
    let repaired = 0
    let messages = decision.messages
    try {
      const wire = repairMessages(messages, settings.placeholder)
      messages = wire.messages
      repaired = wire.repaired
    } catch (error) {
      ctx.logger?.warn?.('empty-message-guard: wire repair failed: %o', error)
    }
    if (settings.logRepairs && (surfaceRepaired > 0 || repaired > 0)) {
      ctx.logger?.info?.(
        'empty-message-guard: session %s — %d empty user payload(s) replaced on the wire, %d on the surface',
        payload.agent?.session?.id ?? 'unknown',
        repaired,
        surfaceRepaired,
      )
    }
    return repaired === 0 ? decision : { ...decision, messages }
  })
}

/**
 * Repair every empty payload currently on the agent's surface.
 * @param {object} agent - the agent whose session is inspected.
 * @param {{placeholder: string, logRepairs: boolean}} settings - resolved config.
 * @param {import('@deepseek-ai/cordis').Context} ctx - context used for logging.
 * @returns {number} how many nodes were repaired.
 */
export function repair(agent, settings, ctx) {
  const session = agent?.session
  if (session === undefined) return 0
  const targets = findEmptyPayloads(session)
  if (targets.length === 0) return 0
  const committed = repairEmptyPayloads(session, targets, settings.placeholder)
  if (settings.logRepairs) {
    ctx.logger?.info?.(
      'empty-message-guard: replaced %d empty user payload(s) on the surface of session %s',
      committed.length,
      session.id,
    )
  }
  return committed.length
}

export { findEmptyPayloads, repairEmptyPayloads } from './guard/repair.js'
export { isEmptyUserPayload } from './guard/detect.js'
