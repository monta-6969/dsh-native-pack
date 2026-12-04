/**
 * Behaviour pins for the two pure pieces of the Host half.
 *
 * These tests run with `node --test` from the package directory and import
 * nothing outside it, so they keep working in any checkout of this plugin.
 * The seed expectations mirror `dsh-session/src/fork.ts`; the wording
 * assertions exist because the synthetic closers are model-visible text.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { latestCompletedPrefixBoundary } from '../src/transfer/boundary.js'
import { buildForkSeed, TOOL_NOT_STARTED, TOOL_OUTCOME_UNKNOWN } from '../src/transfer/fork-seed.js'

let seq = 0
let time = 1000
const reset = () => { seq = 0; time = 1000 }
/** Append-shaped event with a fresh seq/time. */
const ev = (type, data, extra = {}) => ({ type, seq: seq++, time: time++, data, ...extra })

/** Build a log from a list of event factories. */
function logOf(builders) {
  reset()
  return builders.map(build => build())
}

/** A closed turn: start, step, work, end. */
const closedTurn = () => [
  () => ev('turn/start', { turn: 1 }),
  () => ev('step/start', { turn: 1, step: 1 }),
  () => ev('user/message', { message: { role: 'user', content: [] } }),
  () => ev('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
  () => ev('step/end', { turn: 1, step: 1 }),
  () => ev('turn/end', { turn: 1, reason: { kind: 'end' } }),
]

test('boundary is undefined before any turn completes', () => {
  const events = logOf([() => ev('turn/start', { turn: 1 }), () => ev('step/start', { turn: 1, step: 1 })])
  assert.equal(latestCompletedPrefixBoundary(events), undefined)
})

test('boundary is the latest turn/end when the turn is the tail', () => {
  const events = logOf(closedTurn())
  assert.equal(latestCompletedPrefixBoundary(events), 5)
})

test('boundary swallows standalone events after the last turn/end', () => {
  const events = logOf([...closedTurn(), () => ev('session/title', { title: 'named' }), () => ev('agent-preset/selected', { agentPreset: 'ptc' })])
  assert.equal(latestCompletedPrefixBoundary(events), 7)
})

test('boundary stops before a turn that has started', () => {
  const events = logOf([...closedTurn(), () => ev('turn/start', { turn: 2 }), () => ev('step/start', { turn: 2, step: 1 })])
  assert.equal(latestCompletedPrefixBoundary(events), 5)
})

test('boundary stops before an appended user message and an inbox splice', () => {
  const appended = logOf([...closedTurn(), () => ev('user/message', { message: { role: 'user', content: [] } }, { surfaceOp: 'append' })])
  assert.equal(latestCompletedPrefixBoundary(appended), 5)
  const spliced = logOf([...closedTurn(), () => ev('agent/inbox/spliced', {})])
  assert.equal(latestCompletedPrefixBoundary(spliced), 5)
})

test('a replaced user message does not open a new turn', () => {
  const events = logOf([...closedTurn(), () => ev('user/message', { message: { role: 'user', content: [] } }, { surfaceOp: 'replace' })])
  assert.equal(latestCompletedPrefixBoundary(events), 6)
})

test('a seed over a balanced prefix inherits it, marks the cut, and adds no closers', () => {
  const events = logOf(closedTurn())
  const seed = buildForkSeed(events, 5)
  assert.equal(seed.length, 7)
  assert.deepEqual(seed.slice(0, 6), events)
  assert.equal(seed[6].type, 'session/end-seed')
  assert.equal(seed[6].seq, 6)
  assert.deepEqual(seed[6].data, { inherited: true })
  assert.equal(seed[6].time, events[5].time)
})

test('a seed cut inside an open step closes the step, then the turn', () => {
  const events = logOf([() => ev('turn/start', { turn: 3 }), () => ev('step/start', { turn: 3, step: 2 })])
  const seed = buildForkSeed(events, 1)
  assert.deepEqual(seed.map(event => event.type), ['turn/start', 'step/start', 'session/end-seed', 'step/end', 'turn/end'])
  assert.deepEqual(seed.map(event => event.seq), [0, 1, 2, 3, 4])
  const turnEnd = seed.at(-1)
  assert.deepEqual(turnEnd.data, { turn: 3, reason: { kind: 'forked' } })
})

test('an unanswered tool call becomes a forked error result before the step closes', () => {
  const events = logOf([
    () => ev('turn/start', { turn: 4 }),
    () => ev('step/start', { turn: 4, step: 1 }),
    () => ev('assistant/message', { turn: 4, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-a' }] } }),
    () => ev('tool/call', { callId: 'call-a' }),
  ])
  const seed = buildForkSeed(events, 3)
  // 0..3 inherited, 4 the inherited-cut marker, 5 the synthetic result.
  const result = seed[5]
  assert.equal(result.type, 'tool/result')
  assert.equal(result.surfaceOp, 'append')
  assert.deepEqual(result.sourceEventSeqs, [3])
  assert.equal(result.data.message.toolCallId, 'call-a')
  assert.equal(result.data.message.isError, true)
  assert.equal(result.data.error.code, TOOL_OUTCOME_UNKNOWN)
  assert.equal(result.data.message.id, 'forked-tool-result-call-a-5')
  assert.match(result.data.message.content[0].text, /^The history inherited by this branch records this tool call starting/)
  assert.deepEqual(seed.slice(6).map(event => event.type), ['step/end', 'turn/end'])
})

test('a call that never started reports the not-started code', () => {
  const events = logOf([
    () => ev('turn/start', { turn: 5 }),
    () => ev('step/start', { turn: 5, step: 1 }),
    () => ev('assistant/message', { turn: 5, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-b' }] } }),
  ])
  const seed = buildForkSeed(events, 2)
  const result = seed[4]
  assert.equal(result.data.error.code, TOOL_NOT_STARTED)
  assert.equal(result.sourceEventSeqs, undefined)
  assert.match(result.data.message.content[0].text, /^The history inherited by this branch has no record of this tool call starting/)
})

test('an answered call leaves no synthetic result behind', () => {
  const events = logOf([
    () => ev('turn/start', { turn: 6 }),
    () => ev('step/start', { turn: 6, step: 1 }),
    () => ev('assistant/message', { turn: 6, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-c' }] } }),
    () => ev('tool/call', { callId: 'call-c' }),
    () => ev('tool/result', { turn: 6, step: 1, message: { role: 'tool', source: { callId: 'call-c' } } }, { surfaceOp: 'append' }),
  ])
  const seed = buildForkSeed(events, 4)
  assert.deepEqual(seed.slice(6).map(event => event.type), ['step/end', 'turn/end'])
})

test('several pending calls keep the assistant order', () => {
  const events = logOf([
    () => ev('turn/start', { turn: 7 }),
    () => ev('step/start', { turn: 7, step: 1 }),
    () => ev('assistant/message', { turn: 7, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'first' }, { type: 'tool-call', id: 'second' }] } }),
    () => ev('tool/call', { callId: 'second' }),
  ])
  const seed = buildForkSeed(events, 3)
  assert.deepEqual(seed.slice(5, 7).map(event => event.data.message.toolCallId), ['first', 'second'])
  assert.equal(seed[5].data.error.code, TOOL_NOT_STARTED)
  assert.equal(seed[6].data.error.code, TOOL_OUTCOME_UNKNOWN)
  assert.deepEqual(seed.map(event => event.seq), seed.map((_, index) => index))
})
