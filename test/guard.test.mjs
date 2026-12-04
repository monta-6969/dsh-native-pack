/**
 * Behaviour pins for the empty-message guard.
 *
 * The two repairs are exercised separately because they fix different failure
 * modes: the wire repair makes the failed turn's own retry succeed, and the
 * surface repair keeps every later request (and every replay) clean.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, isEmptyUserPayload, repairMessages } from '../src/guard.js'

/** Collect the pre-step waterfall listener one apply() installs. */
function host(config = {}) {
  const listeners = []
  const ctx = {
    on(name, listener) {
      listeners.push({ name, listener })
      return () => {}
    },
    logger: { info() {}, warn() {} },
    get() {},
  }
  apply(ctx, config)
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].name, 'agent/pre-step')
  return listeners[0].listener
}

/** One empty user payload plus the surrounding conversation. */
const emptyMessage = (id = 'm-empty') => ({ id, role: 'user', content: [], source: { kind: 'retry' } })
const textMessage = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

/**
 * A Session stand-in with a surface, event lookup, and an append recorder.
 * @param events - seq to event.
 * @param nodes - visible surface order.
 */
function sessionOf(events, nodes) {
  const appended = []
  const session = {
    id: 'session-guard',
    surface: { nodes: [...nodes] },
    eventAt: (seq) => events.get(seq),
    append(type, data, options) {
      appended.push({ type, data, options })
      return { type, data, seq: 99 }
    },
  }
  return { session, appended }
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

test('wire repair: an empty inbox payload is replaced in this step request', () => {
  const messages = [emptyMessage(), textMessage('m2', 'continue'), { id: 'm3', role: 'assistant', content: [] }]
  const { messages: repaired, repaired: count } = repairMessages(messages, 'placeholder')
  assert.equal(count, 1)
  assert.notEqual(repaired, messages, 'a repaired list is a new array')
  assert.deepEqual(repaired[1], messages[1], 'non-empty messages are untouched')
  assert.deepEqual(repaired[2], messages[2])
  assert.equal(repaired[0].role, 'user')
  assert.deepEqual(repaired[0].content, [{ type: 'text', text: 'placeholder' }])
  assert.equal(repaired[0].source.kind, 'empty-message-guard')
  assert.equal(repaired[0].source.shadowedSource, 'retry')

  const again = repairMessages(repaired, 'placeholder')
  assert.equal(again.repaired, 0, 'a placeholder message is not empty, so the repair is idempotent')
})

test('pre-step: the retry request is repaired and the surface is shadowed', async () => {
  const empty = { type: 'user/message', seq: 3, data: emptyMessage() }
  const events = new Map([[3, empty]])
  const { session, appended } = sessionOf(events, [3])
  const agent = { session }
  const listener = host()
  const payload = { agent, signal: { aborted: false }, messages: [], turn: 2, step: 1 }
  const decision = await listener(payload, async () => ({
    kind: 'enter',
    messages: [emptyMessage('wire-empty'), textMessage('wire-next', 'continue')],
  }))

  assert.equal(decision.messages[0].content[0].text, '(the retried prompt was empty; continue the previous task)')
  assert.equal(decision.messages[1].content[0].text, 'continue')
  // Surface repair: one replace over exactly the empty node.
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'user/message')
  assert.deepEqual(appended[0].options.surfaceOp, { op: 'replace', startSeq: 3, endSeq: 3 })
  assert.deepEqual(appended[0].options.sourceEventSeqs, [3])
})

test('pre-step: a surface replacement is not repaired twice', async () => {
  const empty = { type: 'user/message', seq: 3, data: emptyMessage() }
  const replacement = {
    type: 'user/message',
    seq: 4,
    data: textMessage('fixed', 'placeholder'),
    surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 },
    sourceEventSeqs: [3],
  }
  const events = new Map([[4, replacement], [3, empty]])
  const { session, appended } = sessionOf(events, [4])
  const listener = host()
  await listener({ agent: { session }, signal: { aborted: false }, messages: [], turn: 2, step: 1 }, async () => ({
    kind: 'enter',
    messages: [textMessage('wire-next', 'continue')],
  }))
  assert.equal(appended.length, 0, 'the shadowed node is already gone from the surface')
})

test('pre-step: a placeholder and a disabled guard change nothing', async () => {
  const empty = { type: 'user/message', seq: 1, data: emptyMessage() }
  const { session, appended } = sessionOf(new Map([[1, empty]]), [1])

  const custom = host({ placeholder: '（上一条重试没有正文，请继续之前的任务）' })
  const decision = await custom({ agent: { session }, signal: { aborted: false }, messages: [], turn: 1, step: 1 }, async () => ({
    kind: 'enter',
    messages: [emptyMessage('wire-empty')],
  }))
  assert.equal(decision.messages[0].content[0].text, '（上一条重试没有正文，请继续之前的任务）')
  assert.equal(appended.length, 1)

  appended.length = 0
  session.surface.nodes = [1]
  const disabled = host({ enabled: false })
  const untouched = await disabled({ agent: { session }, signal: { aborted: false }, messages: [], turn: 1, step: 1 }, async () => ({
    kind: 'enter',
    messages: [emptyMessage('wire-empty')],
  }))
  assert.equal(untouched.messages[0].content.length, 0)
  assert.equal(appended.length, 0)
})

test('pre-step: a rejected decision is passed through untouched', async () => {
  const listener = host()
  const decision = { kind: 'reject' }
  const answer = await listener({ agent: {}, signal: { aborted: false } }, async () => decision)
  assert.equal(answer, decision)
})

test('config: unknown keys and bad values fail activation', () => {
  const ctx = { on() { return () => {} }, logger: {}, get() {} }
  assert.throws(() => apply(ctx, { placeholder: '' }), /placeholder/)
  assert.throws(() => apply(ctx, { enabled: 'yes' }), /enabled/)
  assert.throws(() => apply(ctx, { nope: true }), /unknown config key/)
})
