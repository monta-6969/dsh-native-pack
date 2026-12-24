/**
 * Route-level behaviour of the Host half, driven through `apply()` with the
 * smallest honest stand-ins for the Host services it uses.
 *
 * Every assertion here is about what this plugin promises the browser: the
 * roster it lists, the refusals it makes, and the exact `sessionData.create`
 * and `agents.createFromData` calls that carry a conversation. Nothing imports
 * the app, so the test runs in any checkout with `node --test`.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/transfer.js'

const ROUTE = '/api/session.convert-mode'

let seq = 0
let time = 1700000000000
const ev = (type, data, extra = {}) => ({ type, seq: seq++, time: time++, data, ...extra })

/**
 * Build a log whose sequence starts at 0, the way a real Session log does.
 * @param build - events, produced inside the reset scope.
 * @returns the built events.
 */
function log(build) {
  seq = 0
  time = 1700000000000
  return build()
}

/** A one-turn conversation with an identified user and assistant message. */
function conversation() {
  return log(() => [
    ev('turn/start', { turn: 1 }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'hi' }], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'end' } }),
  ])
}

/**
 * Build a context whose `get` answers from `services` and whose `effect`
 * runs the callback immediately.
 * @param services - service name to stand-in.
 * @returns {{ ctx: object, routes: object[] }}
 */
function host(services) {
  const routes = []
  const ctx = {
    get: name => services[name],
    effect: (callback) => {
      const dispose = callback()
      return typeof dispose === 'function' ? dispose : () => {}
    },
  }
  return { ctx, routes }
}

/** Register the plugin and return the route table it captured. */
function mount(services) {
  const captured = []
  const { ctx } = host({
    // Most tests reach creation; pass `sessionData: undefined` to prove the
    // refusal when the Host composes no such service.
    sessionData: sessionData(),
    ...services,
    connection: {
      fetch: {
        register(route) {
          captured.push(route)
          return async () => {}
        },
      },
    },
  })
  apply(ctx)
  assert.equal(captured.length, 1, 'exactly one route is registered')
  const [route] = captured
  assert.equal(route.path, ROUTE)
  assert.deepEqual(route.methods, ['GET', 'POST'])
  return route
}

/** Preset roster stand-in. */
function presets() {
  const mounted = []
  return {
    mounted,
    defaultId: 'ptc',
    async list() {
      return [
        { id: 'ptc', name: 'PTC', order: 2 },
        { id: 'cordis', name: 'Cordis', order: 4 },
        { id: 'broken-mode', name: 'Broken', broken: 'row session/tool-bash never started' },
      ]
    },
    async resolve(id) {
      if (id === 'compose-failed') throw new Error('preset tree did not settle')
      if (!['ptc', 'cordis', 'broken-mode'].includes(id)) {
        // The registry rejects with its own stable code; mirror that shape.
        throw Object.assign(new Error(`Unknown agent preset: ${id}`), { code: 'agent-preset/not-found' })
      }
      return id === 'broken-mode' ? { id, broken: 'row session/tool-bash never started' } : { id }
    },
    async mount(agentCtx, id) {
      mounted.push({ agentCtx, id })
      return { id }
    },
  }
}

/**
 * Session-query stand-in over one conversation plus the two refusal cases.
 * `persistedEventCount` mimics a cold read: the stored prefix length, below the
 * length of `events` when the query synthesized an interrupted-turn closer.
 */
function sessionQuery(events = conversation(), header = {}, persistedEventCount) {
  const disposed = { count: 0 }
  return {
    disposed,
    async observeSession(sessionId, options) {
      if (sessionId === 'session-missing') {
        const error = new Error('session "session-missing" not found')
        error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw error
      }
      const chosen = sessionId === 'session-blank' ? [] : events
      return {
        source: 'live',
        header: { id: sessionId, cwd: 'D:\\tmp', ...header },
        ...(persistedEventCount === undefined ? {} : { persistedEventCount }),
        events: chosen,
        cursor: chosen.length - 1,
        [Symbol.dispose]() { disposed.count += 1 },
      }
    },
  }
}

/**
 * Session-data stand-in that records the creation and returns the writable
 * data an Agent is then started on. The data mirrors the fields the route
 * relies on so a test can inspect the seed it handed over.
 */
function sessionData() {
  const created = []
  return {
    created,
    async create(id, meta, options = {}) {
      const data = {
        id,
        header: { id, ...meta },
        meta,
        inheritedEventCount: options.inheritedEventCount,
        seed: options.seed,
        close: async () => {},
      }
      created.push({ id, meta, options, data })
      return data
    },
  }
}

/** Agent service stand-in that records the creation request and the log writes. */
function agents(behaviour = 'accept') {
  const created = []
  const appended = []
  return {
    created,
    appended,
    async createFromData(data, options) {
      if (behaviour === 'throw') throw new Error('agent factory rejected the seed')
      created.push({ ...options, data, sessionId: data.id })
      return {
        agent: {
          id: data.id,
          session: {
            append(type, payload) {
              appended.push({ sessionId: data.id, type, data: payload })
              return []
            },
          },
        },
      }
    },
  }
}

/** Workspace registry stand-in that records the attachment. */
function workspaces() {
  const attached = []
  return {
    attached,
    list() {
      return [{
        sessionIds: ['session-src'],
        async attachSession(sessionId) { attached.push(sessionId) },
      }]
    },
  }
}

const request = (method, body) => new Request(`http://127.0.0.1:1${ROUTE}`, {
  method,
  ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
})

test('GET answers the roster in declaration order with the default marked', async () => {
  const route = mount({ agentPresets: presets() })
  const response = await route.fetch(request('GET'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.presets.map(row => row.id), ['ptc', 'cordis', 'broken-mode'])
  assert.equal(body.presets[0].isDefault, true)
  assert.equal(body.presets[2].broken.length > 0, true)
  assert.equal(body.defaultId, 'ptc')
})

test('GET explains a deployment with no preset roster', async () => {
  const route = mount({})
  const response = await route.fetch(request('GET'))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.presets, [])
  assert.match(body.unavailable, /no agent preset roster/)
})

test('POST refuses a body without the two identities', async () => {
  const route = mount({})
  assert.equal((await route.fetch(request('POST', {}))).status, 400)
  assert.equal((await route.fetch(request('POST', { sessionId: 'session-src' }))).status, 400)
  assert.equal((await route.fetch(request('POST', { agentPreset: 'cordis' }))).status, 400)
  const notJson = new Request(`http://127.0.0.1:1${ROUTE}`, { method: 'POST', body: 'not json' })
  assert.equal((await route.fetch(notJson)).status, 400)
})

test('POST refuses an unknown or uncomposable mode before touching the Session', async () => {
  const agentsStub = agents()
  const query = sessionQuery()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: query })

  const unknown = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'nope' }))
  assert.equal(unknown.status, 404)
  assert.match((await unknown.json()).error, /unknown mode "nope"/)

  const unresolved = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'compose-failed' }))
  assert.equal(unresolved.status, 500)
  assert.match((await unresolved.json()).error, /cannot resolve mode "compose-failed"/)

  const broken = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'broken-mode' }))
  assert.equal(broken.status, 409)
  assert.match((await broken.json()).error, /cannot be composed/)

  assert.equal(agentsStub.created.length, 0)
  assert.equal(query.disposed.count, 0)
})

test('POST reports a missing source Session and a conversation with no completed turn', async () => {
  const agentsStub = agents()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery() })

  const missing = await route.fetch(request('POST', { sessionId: 'session-missing', agentPreset: 'cordis' }))
  assert.equal(missing.status, 404)

  const blank = await route.fetch(request('POST', { sessionId: 'session-blank', agentPreset: 'cordis' }))
  assert.equal(blank.status, 409)
  assert.match((await blank.json()).error, /no completed turn/)

  assert.equal(agentsStub.created.length, 0)
})

test('POST carries the exact prefix into the requested mode', async () => {
  const presetService = presets()
  const agentsStub = agents()
  const dataStub = sessionData()
  const query = sessionQuery()
  const workspaceService = workspaces()
  const defaults = { currentSelection: () => ({ provider: 'p', model: 'm', reasoningEffort: 'high' }) }
  const route = mount({
    agentPresets: presetService,
    agents: agentsStub,
    sessionData: dataStub,
    sessionQuery: query,
    workspaceRegistry: workspaceService,
    agentDefaultModel: defaults,
  })

  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.match(body.sessionId, /^session-[0-9a-f-]{36}$/)
  assert.equal(body.agentPreset, 'cordis')
  assert.equal(body.inheritedEvents, 6)
  assert.equal(body.modeRecorded, true)
  assert.equal(body.title, '对话（Cordis）', 'an untitled source still gets a distinguishable name')
  assert.equal(body.reloaded, false, 'the source records no mode, so this is not a reload')

  // The carried Session records the mode it actually runs; the seed's inherited
  // selection names the source mode, so only this later event can win the fold.
  // The fallback name is the second log record (there is no title service here).
  assert.deepEqual(agentsStub.appended, [{
    sessionId: body.sessionId,
    type: 'agent-preset/selected',
    data: { agentPreset: 'cordis' },
  }, {
    sessionId: body.sessionId,
    type: 'session/title',
    data: { title: '对话（Cordis）', messageSeqs: [], source: { kind: 'user' } },
  }])

  // The seed and its cut are written through the Session-data service; the
  // Agent only takes ownership of that already-created data.
  const [stored] = dataStub.created
  assert.equal(dataStub.created.length, 1)
  assert.equal(stored.id, body.sessionId)
  assert.equal(stored.options.inheritedEventCount, 6)
  assert.equal(stored.meta.isSeeded, true)
  assert.equal(stored.meta.agentPreset, 'cordis')
  assert.equal(stored.meta.cwd, 'D:\\tmp')
  assert.equal(stored.meta.parentSession, undefined)

  const [creation] = agentsStub.created
  assert.equal(agentsStub.created.length, 1)
  assert.equal(creation.sessionId, body.sessionId)
  assert.equal(creation.mode, 'create')
  assert.equal(creation.signal instanceof AbortSignal, true)

  // Seed: 0..5 inherited, 6 the inherited-cut marker, nothing after it.
  const seed = stored.options.seed
  assert.deepEqual(seed.map(event => event.seq), seed.map((_, index) => index))
  assert.equal(seed.length, 7)
  assert.equal(seed[6].type, 'session/end-seed')
  assert.deepEqual(seed[6].data, { inherited: true })
  assert.equal(seed[6].time, conversation()[5].time)

  // Route fallback is read lazily, exactly like the shipped Session controller.
  assert.equal(creation.agentOptions.provider, 'p')
  assert.equal(creation.agentOptions.model, 'm')
  assert.equal(creation.agentOptions.reasoningEffort, 'high')
  defaults.currentSelection = () => ({ provider: 'q', model: 'n', reasoningEffort: undefined })
  assert.equal(creation.agentOptions.provider, 'q')

  // The preset is composed inside the unpublished Agent scope.
  const agentCtx = { marker: 'agent', on: () => () => {} }
  await creation.setup(agentCtx)
  assert.deepEqual(presetService.mounted, [{ agentCtx, id: 'cordis' }])

  assert.deepEqual(workspaceService.attached, [body.sessionId])
  assert.equal(query.disposed.count, 1, 'the observation lease is released')
})

test('a cold read never inherits the in-memory interrupted closer or its open turn', async () => {
  // Stored: one completed turn (seqs 0..5), then a second turn opened at seq 6
  // and left open by a crash. A cold query synthesizes an `interrupted` closer
  // at seq 7 in memory only, so persistedEventCount stops before it.
  const stored = [...conversation(), ev('turn/start', { turn: 2 })]
  const observed = [...stored, ev('turn/end', { turn: 2, reason: { kind: 'interrupted' } })]
  const dataStub = sessionData()
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionData: dataStub,
    sessionQuery: sessionQuery(observed, {}, stored.length),
  })

  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.inheritedEvents, 6, 'the cut is the last stored completed turn')

  const [storedCall] = dataStub.created
  assert.equal(storedCall.options.inheritedEventCount, 6)
  const seed = storedCall.options.seed
  assert.equal(seed.length, 7)
  assert.equal(seed[6].type, 'session/end-seed')
  assert.equal(seed.some(event => event.type === 'turn/end' && event.data.reason?.kind === 'interrupted'), false,
    'the synthesized closer is not durable history')
  assert.equal(seed.some(event => event.type === 'turn/start' && event.data.turn === 2), false,
    'the open turn before the closer is not inherited either')
  assert.equal(agentsStub.created.length, 1)
})

test('a carried Session is named after its source conversation and its new mode', async () => {
  // The source log carries its own title, which the seed drops at the cut.
  const titled = [...conversation(), ev('session/title', { title: '简单问候 (2)', messageSeqs: [2], source: { kind: 'user' } })]
  const renamed = []
  const titles = {
    rename(session, title) {
      renamed.push({ session, title })
      return { title, seq: 1 }
    },
  }
  const agentsStub = agents()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(titled), sessionTitle: titles })

  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.title, '简单问候 (2)（Cordis）')
  assert.equal(body.modeRecorded, true)
  assert.equal(renamed.length, 1)
  assert.equal(renamed[0].title, '简单问候 (2)（Cordis）')
  assert.equal(typeof renamed[0].session.append, 'function', 'the live carried Session is renamed, not a copy')
  // Only the mode record is appended by hand when the title service accepts the name.
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected'])
})

test('a Host without the title service still names the carried Session by log record', async () => {
  const titled = [...conversation(), ev('session/title', { title: 'rename me', messageSeqs: [2], source: { kind: 'user' } })]
  const agentsStub = agents()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(titled) })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'ptc' }))).json()
  assert.equal(body.title, 'rename me（PTC）')
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected', 'session/title'])
  assert.deepEqual(agentsStub.appended[1].data, { title: 'rename me（PTC）', messageSeqs: [], source: { kind: 'user' } })
})

test('a title appended to the open turn after the cut does not name the carried Session', async () => {
  // 0..5 closed turn, 6 a standalone rename included in the cut, 7 turn/start
  // and 8 a rename produced while that open turn was running (not inherited).
  const source = [
    ...conversation(),
    ev('session/title', { title: '已完成的标题', messageSeqs: [2], source: { kind: 'user' } }),
    ev('turn/start', { turn: 2 }),
    ev('session/title', { title: '未继承的新标题', messageSeqs: [], source: { kind: 'user' } }),
  ]
  const agentsStub = agents()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(source) })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.inheritedEvents, 7, 'the cut includes the completed title but stops before the open turn')
  assert.equal(body.title, '已完成的标题（Cordis）')
  const [creation] = agentsStub.created
  assert.equal(creation.data.seed.length, 8)
  assert.equal(creation.data.seed.some(event => event.data?.title === '未继承的新标题'), false)
})

test('a mode selection appended to the open turn does not turn the carry into a reload', async () => {
  // The inherited prefix records cordis; ptc was selected only after turn 2
  // opened, so it never enters the seed and cannot make a ptc carry a reload.
  const source = [
    ...conversation(),
    ev('agent-preset/selected', { agentPreset: 'cordis' }),
    ev('turn/start', { turn: 2 }),
    ev('agent-preset/selected', { agentPreset: 'ptc' }),
  ]
  const agentsStub = agents()
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(source) })

  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'ptc' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.reloaded, false, 'the seeded mode record is cordis; the later ptc selection is not inherited')
  assert.equal(body.title, '对话（PTC）', 'a mode change, not the reload marker')
  const [creation] = agentsStub.created
  assert.deepEqual(
    creation.data.seed.filter(event => event.type === 'agent-preset/selected').map(event => event.data.agentPreset),
    ['cordis'],
  )
  assert.deepEqual(agentsStub.appended.find(entry => entry.type === 'agent-preset/selected')?.data, { agentPreset: 'ptc' })
})

test('a long title keeps the mode suffix visible within the byte budget', async () => {
  const long = '长'.repeat(120)
  const titled = [...conversation(), ev('session/title', { title: long, messageSeqs: [2], source: { kind: 'user' } })]
  const route = mount({ agentPresets: presets(), agents: agents(), sessionQuery: sessionQuery(titled) })
  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  // The fallback honors the session-title service's byte budget (80 for a Host
  // without the service) and reserves the suffix instead of truncating it off.
  assert.ok(Buffer.byteLength(body.title, 'utf8') <= 80, `title bytes: ${Buffer.byteLength(body.title, 'utf8')}`)
  assert.match(body.title, /…（Cordis）$/u)
})

test('a title service that refuses the Session falls back to the same log record', async () => {
  const titled = [...conversation(), ev('session/title', { title: 'kept', messageSeqs: [2], source: { kind: 'user' } })]
  const agentsStub = agents()
  const titles = { rename() { throw new Error('session is not live in this store') } }
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(titled), sessionTitle: titles })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.title, 'kept（Cordis）')
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected', 'session/title'])
})

test('a successful carry reports a mode record that did not land', async () => {
  const refusing = {
    async createFromData(data) {
      return {
        agent: {
          id: data.id,
          session: { append() { throw new Error('session store is read-only') } },
        },
      }
    },
  }
  const route = mount({ agentPresets: presets(), agents: refusing, sessionQuery: sessionQuery() })
  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 200, 'the Session exists even when its record cannot be written')
  const body = await response.json()
  assert.equal(body.modeRecorded, false)
  assert.match(body.warning, /cannot record mode "cordis".*session store is read-only/)
})

test('carrying a conversation into its own mode re-applies the current composition', async () => {
  // The source runs cordis and records its title; its own YAML was edited since.
  const source = log(() => [
    ev('turn/start', { turn: 1 }),
    ev('agent-preset/selected', { agentPreset: 'cordis' }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ev('assistant/message', { turn: 1, step: 1, stream: [], message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'hi' }], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'end' } }),
    ev('session/title', { title: '简单问候 (2)', messageSeqs: [3], source: { kind: 'user' } }),
  ])
  const presetService = presets()
  const agentsStub = agents()
  const route = mount({ agentPresets: presetService, agents: agentsStub, sessionQuery: sessionQuery(source) })

  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.reloaded, true)
  assert.deepEqual(agentsStub.created[0].data.meta.agentPreset, 'cordis')
  // A fresh mount of the current revision is exactly the point of the reload.
  const agentCtx = { marker: 'agent', on: () => () => {} }
  await agentsStub.created[0].setup(agentCtx)
  assert.deepEqual(presetService.mounted, [{ agentCtx, id: 'cordis' }])
  assert.equal(body.title, '简单问候 (2)（Cordis · reload）')
  assert.equal(body.modeRecorded, true)
})

test('repeated reloads of one chain keep distinct names', async () => {
  const source = log(() => [
    ev('turn/start', { turn: 1 }),
    ev('agent-preset/selected', { agentPreset: 'cordis' }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'end' } }),
    ev('session/title', { title: '简单问候 (2)（Cordis · reload）', messageSeqs: [3], source: { kind: 'user' } }),
    ev('session/title', { title: '简单问候 (2)（Cordis · reload 2）', messageSeqs: [3], source: { kind: 'user' } }),
  ])
  const route = mount({ agentPresets: presets(), agents: agents(), sessionQuery: sessionQuery(source) })
  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.title, '简单问候 (2)（Cordis · reload 3）')
})

test('converting to a different mode is not a reload', async () => {
  const source = log(() => [
    ev('turn/start', { turn: 1 }),
    ev('agent-preset/selected', { agentPreset: 'ptc' }),
    ev('step/start', { turn: 1, step: 1 }),
    ev('user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
    ev('step/end', { turn: 1, step: 1 }),
    ev('turn/end', { turn: 1, reason: { kind: 'end' } }),
    ev('session/title', { title: 'grease', messageSeqs: [3], source: { kind: 'user' } }),
  ])
  const route = mount({ agentPresets: presets(), agents: agents(), sessionQuery: sessionQuery(source) })
  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.reloaded, false)
  assert.equal(body.title, 'grease（Cordis）')
})

test('a carried Session records the child routes a fresh Session would be given', async () => {
  const routes = [
    { provider: 'antigravity-acp', model: 'gemini-4-neon' },
    { provider: 'antigravity-acp', model: 'gemini-4-hydrogen' },
  ]
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(),
    subagentModelSelection: { current: () => ({ enabled: true, allowedModels: routes }) },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 2)
  // The policy is a log-only event, so it must land beside the mode record.
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), [
    'agent-preset/selected',
    'subagent/model-selection-policy',
    'session/title',
  ])
  assert.deepEqual(agentsStub.appended[1].data, { allowedModels: routes })
})

test('the authorization a conversation already held is narrowed to the current opt-in', async () => {
  const authorized = [{ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }]
  const current = [{ provider: 'x', model: 'y' }]
  const source = [...conversation(), ev('subagent/model-selection-policy', { allowedModels: authorized })]
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(source),
    // The fold takes the first policy, so the inherited event must be rewritten
    // rather than appended after it.
    subagentModelSelection: { current: () => ({ enabled: true, allowedModels: current }) },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  const [creation] = agentsStub.created
  assert.deepEqual(
    creation.data.seed.filter(event => event.type === 'subagent/model-selection-policy').map(event => event.data),
    [{ allowedModels: current }],
    'the seed carries exactly the current opt-in',
  )
  // No second policy is appended after the seed.
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected', 'session/title'])
})

test('a conversation with a policy stays usable when the opt-in is turned off', async () => {
  const authorized = [{ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }]
  const source = [...conversation(), ev('subagent/model-selection-policy', { allowedModels: authorized })]
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(source),
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: authorized }) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'commandcode', model: 'deepseek-v4.1-flash-fast' }) },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  const [creation] = agentsStub.created
  assert.deepEqual(
    creation.data.seed.filter(event => event.type === 'subagent/model-selection-policy').map(event => event.data),
    [{ allowedModels: [{ provider: 'commandcode', model: 'deepseek-v4.1-flash-fast' }] }],
    'an opted-out Host records the session default route, which authorizes nothing extra',
  )
})

test('the chosen mode installs the shipped model-switch pre-step notice', async () => {
  const agentsStub = agents()
  const presetStub = presets()
  const route = mount({ agentPresets: presetStub, agents: agentsStub, sessionQuery: sessionQuery() })
  await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))

  const registered = []
  const agentCtx = { on(name, listener, options) { registered.push({ name, listener, options }); return () => {} } }
  await agentsStub.created[0].setup(agentCtx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'agent/pre-step')
  assert.deepEqual(presetStub.mounted.map(entry => entry.id), ['cordis'])
})

test('an opted-out Host records no child-route policy at all', async () => {
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(),
    subagentModelSelection: { current: () => ({ enabled: false, allowedModels: [{ provider: 'x', model: 'y' }] }) },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, null)
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected', 'session/title'])
  assert.equal(agentsStub.appended[1].data.title, '对话（Cordis）', 'an untitled source still gets a distinguishable name')
})

test('an unusable route list authorizes nothing and repeats are recorded once', async () => {
  const unusable = await (await mount({
    agentPresets: presets(),
    agents: agents(),
    sessionQuery: sessionQuery(),
    subagentModelSelection: {
      current: () => ({ enabled: true, allowedModels: [{ provider: '', model: 'y' }, { provider: 'x' }] }),
    },
  }).fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(unusable.modelSelection, null, 'an empty id cannot become a policy route')

  const agentsStub = agents()
  const body = await (await mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(),
    subagentModelSelection: {
      current: () => ({
        enabled: true,
        allowedModels: [{ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }],
      }),
    },
  }).fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  assert.deepEqual(agentsStub.appended[1].data, { allowedModels: [{ provider: 'p', model: 'm' }] })
})

test('a setting exposed only as live config cells still authorizes the carried Session', async () => {
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(),
    subagentModelSelection: {
      config: {
        enabled: { get: () => true },
        allowedModels: { get: () => [{ provider: 'p', model: 'm' }] },
      },
    },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  assert.deepEqual(agentsStub.appended[1].data, { allowedModels: [{ provider: 'p', model: 'm' }] })
})

test('an inconsistent opt-in and a refused policy write are reported, never thrown', async () => {
  const inconsistent = await (await mount({
    agentPresets: presets(),
    agents: agents(),
    sessionQuery: sessionQuery(),
    subagentModelSelection: { current: () => { throw new Error('enabled subagent model selection requires at least one allowed model') } },
  }).fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(inconsistent.modelSelection, null)

  const sealed = {
    async createFromData(data) {
      return {
        agent: {
          id: data.id,
          session: {
            append(type) {
              if (type === 'subagent/model-selection-policy') throw new Error('policy store is sealed')
              return []
            },
          },
        },
      }
    },
  }
  const body = await (await mount({
    agentPresets: presets(),
    agents: sealed,
    sessionQuery: sessionQuery(),
    subagentModelSelection: { current: () => ({ enabled: true, allowedModels: [{ provider: 'p', model: 'm' }] }) },
  }).fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, null)
  assert.match(body.warning, /child-route authorization.*policy store is sealed/)
})

test('POST still answers with the new Session when grouping fails', async () => {
  const agentsStub = agents()
  const refusing = {
    list: () => [{
      sessionIds: ['session-src'],
      attachSession: async () => { throw new Error('workspace is being edited') },
    }],
  }
  const route = mount({ agentPresets: presets(), agents: agentsStub, sessionQuery: sessionQuery(), workspaceRegistry: refusing })
  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'ptc' }))
  assert.equal(response.status, 200)
  assert.match((await response.json()).sessionId, /^session-/)
})

test('POST surfaces a creation failure without losing the carried identity', async () => {
  const route = mount({ agentPresets: presets(), agents: agents('throw'), sessionQuery: sessionQuery() })
  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.match(body.error, /cannot carry the conversation into mode "cordis": agent factory rejected the seed/)
  assert.match(body.sessionId, /^session-/)
})

test('POST refuses to run without the services it needs', async () => {
  const roster = mount({ agentPresets: presets(), agents: agents() })
  const noQuery = await roster.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(noQuery.status, 500)
  assert.match((await noQuery.json()).error, /session-query/)

  const noAgents = mount({ agentPresets: presets(), sessionQuery: sessionQuery() })
  const noAgentService = await noAgents.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(noAgentService.status, 500)
  assert.match((await noAgentService.json()).error, /agent service/)

  const noRoster = mount({ agents: agents(), sessionQuery: sessionQuery() })
  const noPresets = await noRoster.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(noPresets.status, 503)
  assert.match((await noPresets.json()).error, /no agent preset roster/)

  const noData = mount({
    agentPresets: presets(),
    agents: agents(),
    sessionQuery: sessionQuery(),
    sessionData: undefined,
  })
  const noDataService = await noData.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(noDataService.status, 503)
  assert.match((await noDataService.json()).error, /session-data service/)
})

test('a failed creation archives the half-written stored Session', async () => {
  const archived = []
  const route = mount({
    agentPresets: presets(),
    agents: agents('throw'),
    sessionQuery: sessionQuery(),
    workspaceRegistry: {
      list: () => [],
      archiveSession: async (sessionId, options) => { archived.push({ sessionId, options }) },
    },
  })
  const response = await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.match(body.sessionId, /^session-/)
  assert.equal(archived.length, 1)
  assert.deepEqual(archived[0].options, { stopActivity: true })
  assert.equal(body.archived, true)
})

test('a delegated source attaches the carried Session to its ancestor workspace', async () => {
  const attached = []
  const route = mount({
    agentPresets: presets(),
    agents: agents(),
    sessionQuery: sessionQuery(conversation(), { origin: 'subagent', parentSession: 'session-parent' }),
    workspaceRegistry: {
      list: () => [{ sessionIds: ['session-parent'], attachSession: async (id) => { attached.push(id) } }],
      archiveSession: async () => {},
    },
    sessionPersistence: {
      stat: async (id) => (id === 'session-src'
        ? { header: { id, origin: 'subagent', parentSession: 'session-parent' } }
        : undefined),
    },
  })
  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.deepEqual(attached, [body.sessionId])
})

test('a mode name with full-width parentheses keeps counting reloads', async () => {
  const label = '复合（子代理）'
  const presetStub = {
    defaultId: 'composite',
    mounted: [],
    async list() { return [{ id: 'composite', name: label }] },
    async resolve(id) { return { id } },
    async mount(agentCtx, id) { presetStub.mounted.push(id) },
  }
  const title = (value) => ev('session/title', { title: value })
  const source = [
    ...conversation(),
    ev('agent-preset/selected', { agentPreset: 'composite' }),
    title(`原始（${label} · reload）`),
  ]
  const agentsStub = agents()
  const route = mount({ agentPresets: presetStub, agents: agentsStub, sessionQuery: sessionQuery(source) })
  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'composite' }))).json()
  assert.equal(body.reloaded, true)
  assert.equal(body.title, `原始（${label} · reload 2）`)
  const recorded = agentsStub.appended.find(entry => entry.type === 'session/title')
  assert.equal(recorded.data.title, `原始（${label} · reload 2）`)
})

test('0.3.0: the child routes come from allowedRoutes() of the live setting', async () => {
  // 0.3.0 的子代理选型服务只答 allowedRoutes()（关闭时 undefined），没有 current()。
  const routes = [{ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }]
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(),
    subagentModelSelection: { allowedRoutes: () => routes },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  assert.deepEqual(
    agentsStub.appended.map(entry => entry.type),
    ['agent-preset/selected', 'subagent/model-selection-policy', 'session/title'],
  )
  assert.deepEqual(agentsStub.appended[1].data, { allowedModels: routes })
})

test('0.3.0: an all-off allowedRoutes() falls back to the session default route', async () => {
  const authorized = [{ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }]
  const source = [...conversation(), ev('subagent/model-selection-policy', { allowedModels: authorized })]
  const agentsStub = agents()
  const route = mount({
    agentPresets: presets(),
    agents: agentsStub,
    sessionQuery: sessionQuery(source),
    subagentModelSelection: { allowedRoutes: () => undefined },
    agentDefaultModel: { currentSelection: () => ({ provider: 'commandcode', model: 'deepseek-v4.1-flash-fast' }) },
  })

  const body = await (await route.fetch(request('POST', { sessionId: 'session-src', agentPreset: 'cordis' }))).json()
  assert.equal(body.modelSelection, 1)
  const [creation] = agentsStub.created
  assert.deepEqual(
    creation.data.seed.filter(event => event.type === 'subagent/model-selection-policy').map(event => event.data),
    [{ allowedModels: [{ provider: 'commandcode', model: 'deepseek-v4.1-flash-fast' }] }],
    'the opt-in being off narrows the inherited policy to the default route',
  )
  assert.deepEqual(agentsStub.appended.map(entry => entry.type), ['agent-preset/selected', 'session/title'])
})