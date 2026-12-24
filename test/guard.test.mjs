/**
 * Behaviour pins for the empty-message guard (task-8 F1).
 *
 * The durable retry record must stay exactly what the official
 * `conversationContinuation` projection and chat UI expect: an append-origin
 * `user/message` with `source.kind === 'retry'` and `content: []`. The
 * placeholder is substituted only in a request copy at the `llm/stream`
 * boundary, so replay/resume/fork and a second retry keep seeing the original.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, inject, isEmptyUserPayload, repairMessages } from '../src/guard.js'

const PLACEHOLDER = '(the retried prompt was empty; continue the previous task)'

/** One empty user payload plus the surrounding conversation. */
const emptyMessage = (id = 'm-empty') => ({ id, role: 'user', content: [], source: { kind: 'retry' } })
const textMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

const collect = async (stream) => {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/**
 * A minimal `llm/stream` waterfall: the plugin's listeners wrap one base
 * adapter. `ctx.llm.stream(options)` starts a fresh chain for that call, the
 * way Cordis re-enters the waterfall when a listener calls `ctx.llm.stream`.
 * @param - the base adapter's chunk producer.
 * @param config - the guard row config.
 */
function wireHost(respond, config = {}) {
  const handlers = []
  const infos = []
  const warnings = []
  const ctx = {
    on(name, listener) {
      handlers.push({ name, listener })
      return () => {}
    },
    logger: {
      info: (...args) => infos.push(args),
      warn: (...args) => warnings.push(args),
    },
    get() {},
  }
  ctx.llm = {
    stream(options) {
      let index = 0
      const next = () => {
        if (index >= handlers.length) return respond(options)
        const handler = handlers[index++]
        return handler.listener(options, next)
      }
      return next()
    },
  }
  apply(ctx, config)
  return { ctx, handlers, infos, warnings }
}

test('detect: only a user message that serializes to nothing is empty', () => {
  assert.equal(isEmptyUserPayload({ role: 'user', content: [] }), true)
  assert.equal(isEmptyUserPayload({ role: 'user', content: '' }), true)
  assert.equal(isEmptyUserPayload({ role: 'user', content: [{ type: 'text', text: '' }] }), true)
  assert.equal(isEmptyUserPayload({ role: 'user', content: [{ type: 'text', text: 'x' }] }), false)
  assert.equal(isEmptyUserPayload({ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }), false)
  assert.equal(isEmptyUserPayload({ role: 'assistant', content: [] }), false)
  assert.equal(isEmptyUserPayload(null), false)
})

test('repairMessages: pure list substitution; non-empty entries keep their identity', () => {
  const messages = [emptyMessage(), textMessage('m3', 'continue'), { id: 'm4', role: 'assistant', content: [] }]
  const { messages: repaired, repaired: count } = repairMessages(messages, 'placeholder')
  assert.equal(count, 1)
  assert.notEqual(repaired, messages, 'a repaired list is a new array')
  assert.deepEqual(repaired[1], messages[1], 'non-empty messages are untouched')
  assert.equal(repaired[1], messages[1], 'non-empty messages are reused by identity')
  assert.equal(repaired[2], messages[2])
  assert.equal(repaired[0].role, 'user')
  assert.deepEqual(repaired[0].content, [{ type: 'text', text: 'placeholder' }])
  assert.equal(repaired[0].source.kind, 'empty-message-guard')
  assert.equal(repaired[0].source.shadowedSource, 'retry')
  assert.equal(messages[0].content.length, 0, 'the input message is never mutated')

  const again = repairMessages(repaired, 'placeholder')
  assert.equal(again.repaired, 0, 'a placeholder message is not empty, so the repair is idempotent')
  assert.equal(again.messages, repaired, 'an already-repaired list is returned unchanged')
})

test('install: registers only the llm/stream listener and depends on llm', () => {
  const { handlers } = wireHost(async function* () {
    yield { type: 'text-delta', text: 'ok' }
  })
  assert.deepEqual(inject, ['llm'])
  assert.deepEqual(handlers.map((handler) => handler.name), ['llm/stream'])
})

test('llm/stream: an empty retry payload is replaced only in the request copy', async () => {
  const retry = emptyMessage('retry-1')
  const prompt = textMessage('u1', 'please continue')
  const messages = Object.freeze([prompt, retry])
  const request = Object.freeze({
    provider: 'p',
    model: 'm',
    reasoningEffort: 'high',
    sessionId: 's1',
    tools: [],
    messages,
  })
  const seen = []
  const { ctx, infos } = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  })

  const chunks = await collect(ctx.llm.stream(request))
  assert.deepEqual(chunks, [{ type: 'text-delta', text: 'ok' }])
  assert.equal(seen.length, 1, 'the marked copy reaches the adapter without a second repair')

  const sent = seen[0]
  assert.notEqual(sent, request, 'the adapter receives a copy, never the loop request')
  assert.notEqual(sent.messages, request.messages)
  assert.equal(sent.provider, 'p')
  assert.equal(sent.model, 'm')
  assert.equal(sent.reasoningEffort, 'high')
  assert.equal(sent.sessionId, 's1')
  assert.equal(sent.tools, request.tools)
  assert.equal(sent.messages[0], prompt, 'non-empty messages pass through by identity')
  assert.deepEqual(sent.messages[1].content, [{ type: 'text', text: PLACEHOLDER }])
  assert.equal(sent.messages[1].source.kind, 'empty-message-guard')

  // The loop request, its messages, and the durable retry record are untouched.
  assert.equal(request.messages, messages)
  assert.equal(request.messages[1], retry)
  assert.equal(retry.content.length, 0)
  assert.equal(retry.id, 'retry-1')
  assert.equal(retry.source.kind, 'retry')
  assert.equal(Object.isFrozen(request), true)

  assert.equal(infos.length, 1)
  assert.match(String(infos[0][0]), /request boundary/)
  assert.equal(infos[0][2], 1)
})

test('llm/stream: every empty user payload in the copy is substituted', async () => {
  const request = {
    provider: 'p',
    model: 'm',
    messages: [emptyMessage('r1'), textMessage('u2', 'hi'), { id: 'r3', role: 'user', content: [{ type: 'text', text: '' }] }],
  }
  const seen = []
  const { ctx, infos } = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  })
  await collect(ctx.llm.stream(request))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].messages.length, 3)
  assert.deepEqual(seen[0].messages[0].content, [{ type: 'text', text: PLACEHOLDER }])
  assert.equal(seen[0].messages[1], request.messages[1])
  assert.deepEqual(seen[0].messages[2].content, [{ type: 'text', text: PLACEHOLDER }])
  assert.equal(infos[0][2], 2)
  assert.equal(request.messages[0].content.length, 0)
  assert.equal(request.messages[2].content[0].text, '')
})

test('llm/stream: a request without empty payloads is forwarded as the exact same object', async () => {
  const seen = []
  const request = Object.freeze({
    provider: 'p',
    model: 'm',
    messages: Object.freeze([textMessage('u1', 'hi'), { id: 'a1', role: 'assistant', content: [] }]),
  })
  const { ctx, infos } = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  })
  await collect(ctx.llm.stream(request))
  assert.equal(seen.length, 1)
  assert.equal(seen[0], request, 'no copy and no re-dispatch when there is nothing to repair')
  assert.equal(infos.length, 0)
})

test('llm/stream: an already substituted request is not repaired again', async () => {
  const seen = []
  const { messages: once } = repairMessages([emptyMessage('r1')], PLACEHOLDER)
  const request = Object.freeze({ provider: 'p', model: 'm', messages: Object.freeze(once) })
  const { ctx, infos } = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  })
  await collect(ctx.llm.stream(request))
  assert.equal(seen.length, 1)
  assert.equal(seen[0], request)
  assert.equal(infos.length, 0)
})

test('llm/stream: custom placeholder and disabled guard', async () => {
  const seen = []
  const request = { provider: 'p', model: 'm', sessionId: 's1', messages: [emptyMessage('r1')] }
  const custom = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  }, { placeholder: '（上一条重试没有正文，请继续之前的任务）' })
  await collect(custom.ctx.llm.stream(request))
  assert.equal(seen[0].messages[0].content[0].text, '（上一条重试没有正文，请继续之前的任务）')
  assert.equal(seen[0].messages[0].source.kind, 'empty-message-guard')
  assert.equal(custom.infos.length, 1)

  seen.length = 0
  const disabled = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  }, { enabled: false })
  await collect(disabled.ctx.llm.stream(request))
  assert.equal(seen[0], request, '关掉后不改写、不重新分发')
  assert.equal(seen[0].messages[0].content.length, 0)
  assert.equal(disabled.infos.length, 0)
})

test('llm/stream: logRepairs=false silences the repair log but still repairs', async () => {
  const seen = []
  const request = { provider: 'p', model: 'm', sessionId: 's1', messages: [emptyMessage('r1')] }
  const { ctx, infos } = wireHost(async function* (options) {
    seen.push(options)
    yield { type: 'text-delta', text: 'ok' }
  }, { logRepairs: false })
  await collect(ctx.llm.stream(request))
  assert.equal(seen[0].messages[0].content[0].text, PLACEHOLDER)
  assert.equal(infos.length, 0)
})

/**
 * The shipped rc.4 `conversationContinuation` rules
 * (`dsh-api-session-controller/src/continuation.ts:9-58`), copied minimally so
 * this regression pin can run under plain `node` without the installed asar.
 */
const CONTINUABLE_FAILURES = new Set([
  'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS',
])

function continuationEnding(events) {
  const EMPTY = { admitted: false, failedAttempt: false, ending: null }
  let state = EMPTY
  for (const event of events) {
    switch (event.type) {
      case 'turn/start':
        state = EMPTY
        break
      case 'step/start':
      case 'assistant/message':
        if (state.failedAttempt) state = { ...state, failedAttempt: false }
        break
      case 'user/message':
        if (!state.admitted && event.surfaceOp === 'append'
          && ((event.data.source.kind === 'user' && event.data.content.length > 0)
            || (event.data.source.kind === 'retry' && event.data.content.length === 0))) {
          state = { ...state, admitted: true }
        }
        break
      case 'assistant/attempt':
        if (!state.failedAttempt) state = { ...state, failedAttempt: true }
        break
      case 'turn/end': {
        const ending = event.data.reason.kind === 'error'
          && CONTINUABLE_FAILURES.has(event.data.reason.error.code)
          && state.admitted && state.failedAttempt ? event.seq : null
        state = ending === null ? EMPTY : { ...EMPTY, ending }
        break
      }
      default:
        break
    }
  }
  return state.ending
}

test('F1 regression: the loop-durable retry message stays retry, so a second failure is still retryable', async () => {
  const retry = emptyMessage('retry-1')
  const session = { id: 'session-guard', surface: { nodes: [] }, eventAt: () => undefined }
  const listeners = []
  const ctx = {
    on(name, listener) {
      listeners.push({ name, listener })
      return () => {}
    },
    logger: { info() {}, warn() {} },
    get() {},
  }
  apply(ctx, { logRepairs: false })

  // The loop calls the agent/pre-step waterfall with the claimed inbox message;
  // the guard must not rewrite the retry that the loop is about to persist.
  let decision = { kind: 'enter', messages: [retry] }
  const payload = { agent: { session }, messages: [retry], signal: { aborted: false }, turn: 2, step: 1 }
  for (const { name, listener } of listeners) {
    if (name === 'agent/pre-step') decision = await listener(payload, async () => decision)
  }

  // dsh-agent-loop/src/agent.ts:445-455 persists decision.messages as append-origin user/message.
  const durable = decision.messages[0]
  assert.equal(durable, retry, 'the durable retry message keeps its identity')
  assert.equal(durable.id, 'retry-1')
  assert.equal(durable.source.kind, 'retry')
  assert.deepEqual(durable.content, [])

  let seq = 0
  const event = (type, data, extra = {}) => ({ type, seq: ++seq, data, ...extra })
  const events = [
    event('turn/start', { turn: 2 }),
    event('user/message', durable, { surfaceOp: 'append' }),
    event('step/start', { turn: 2, step: 1 }),
    event('assistant/attempt', { turn: 2, step: 1 }),
    event('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'connection reset' } } }),
  ]
  assert.equal(
    continuationEnding(events),
    events.at(-1).seq,
    'ending points at the failed turn/end, so the Retry control stays offered',
  )
})

test('F1 regression: the old guard placeholder would have emptied the continuation ending', () => {
  // What the old pre-step wire repair persisted: non-empty content with a custom
  // source kind. Neither continuation branch admits it, hence ending = null.
  const rewritten = {
    id: 'empty-message-guard-live-0-retry-1',
    role: 'user',
    content: [{ type: 'text', text: PLACEHOLDER }],
    source: { kind: 'empty-message-guard', form: 'wire-repair', shadowedSource: 'retry' },
  }
  let seq = 0
  const event = (type, data, extra = {}) => ({ type, seq: ++seq, data, ...extra })
  const events = [
    event('turn/start', { turn: 2 }),
    event('user/message', rewritten, { surfaceOp: 'append' }),
    event('step/start', { turn: 2, step: 1 }),
    event('assistant/attempt', { turn: 2, step: 1 }),
    event('turn/end', { turn: 2, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'connection reset' } } }),
  ]
  assert.equal(continuationEnding(events), null, 'sanity: the rewritten message is not a recognised continuation')
})

test('config: unknown keys and bad values fail activation', () => {
  const ctx = { on() { return () => {} }, logger: {}, get() {} }
  assert.throws(() => apply(ctx, { placeholder: '' }), /placeholder/)
  assert.throws(() => apply(ctx, { enabled: 'yes' }), /enabled/)
  assert.throws(() => apply(ctx, { nope: true }), /unknown config key/)
})
