/**
 * Fork-seed construction, ported from the shipped DSH 0.2.2-rc.5 sources
 * (`dsh-session/src/fork.ts` and `dsh-session/src/repair.ts`).
 *
 * Why a port instead of an import: a linked (local, `link:`) profile plugin
 * resolves a bare `@deepseek-ai/*` request only when its own package.json
 * declares that name as a peer dependency, and even then through the profile's
 * interception layer rather than the app's own module tree. Keeping this file
 * import-free of the app means the plugin loads from any directory, with no
 * version negotiation, and still produces byte-identical seeds.
 *
 * Behaviour that matters and is therefore preserved exactly:
 * - the inclusive prefix is copied by identity, never rewritten;
 * - one `session/end-seed` marker (`{ inherited: true }`) is appended at
 *   `boundary + 1`, so the child's inherited cut is explicit in its own log;
 * - an open tail turn is balanced with synthetic error tool results first, then
 *   `step/end`, then `turn/end` with reason `forked`;
 * - the model-visible closer wording is the shipped wording, verbatim: this text
 *   is what the next model turn reads about the cut.
 *
 * @module dsh-native-pack/transfer/fork-seed
 */

/** Recovery code for an assistant tool request that never reached a recorded call start. */
export const TOOL_NOT_STARTED = 'TOOL_NOT_STARTED'

/** Recovery code for a recorded tool call whose completed outcome was not durably recorded. */
export const TOOL_OUTCOME_UNKNOWN = 'TOOL_OUTCOME_UNKNOWN'

/**
 * Model-visible wording of the synthetic error tool results a fork seed adds.
 * Copied verbatim from `dsh-session/src/repair.ts` (`forked` cause).
 */
const FORKED_CLOSER_TEXT = {
  started: 'The history inherited by this branch records this tool call starting but does not include its result. The parent session may have completed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
  notStarted: 'The history inherited by this branch has no record of this tool call starting. The parent session may have executed it after the fork point. Decide whether to retry from the tool semantics: retry only if the operation is read-only or idempotent; if it may have side effects, first verify external state or ask the user. Do not retry blindly.',
}

/**
 * Track unanswered assistant tool requests from one event prefix.
 *
 * State is identities plus the last observed seq/time, never event history.
 * Closed steps and turn boundaries discard pending requests; a `tool/result`
 * removes its call only when the committed surface appended it for the same
 * turn and step.
 */
class ToolCallRecovery {
  /** Pending call id to the turn/step that opened it, and the recorded start seq when known. */
  pendingCalls = new Map()

  /** Last observed event position; synthetic events continue from here. */
  last

  /**
   * Consume the next event of the prefix.
   * @param {object} event - one event, in sequence order.
   */
  observe(event) {
    this.last = { seq: event.seq, time: event.time }
    switch (event.type) {
      case 'turn/start':
      case 'turn/end':
      case 'step/end':
        this.pendingCalls.clear()
        break
      case 'assistant/message':
        for (const block of event.data.message.content) {
          if (block.type === 'tool-call') {
            this.pendingCalls.set(block.id, { turn: event.data.turn, step: event.data.step })
          }
        }
        break
      case 'tool/call': {
        const entry = this.pendingCalls.get(event.data.callId)
        if (entry !== undefined) entry.callSeq = event.seq
        break
      }
      case 'tool/result': {
        const callId = event.data.message.source.callId
        const entry = this.pendingCalls.get(callId)
        if (event.surfaceOp === 'append' && entry !== undefined
          && entry.turn === event.data.turn && entry.step === event.data.step) {
          this.pendingCalls.delete(callId)
        }
        break
      }
      default:
        break
    }
  }

  /**
   * Build conservative error results for every remaining call, in assistant order.
   * @returns the synthetic tool/result events; empty when nothing is outstanding.
   */
  results() {
    if (this.last === undefined) return []
    let seq = this.last.seq + 1
    const time = this.last.time
    const results = []
    for (const [callId, entry] of this.pendingCalls) {
      const started = entry.callSeq !== undefined
      // The id embeds the seq this result will carry, so read it before the
      // increment (the shipped implementation does the same).
      const id = `forked-tool-result-${callId}-${seq}`
      const resultSeq = seq++
      results.push({
        type: 'tool/result',
        seq: resultSeq,
        time,
        data: {
          turn: entry.turn,
          step: entry.step,
          message: {
            id,
            role: 'tool',
            toolCallId: callId,
            isError: true,
            source: { kind: 'tool', callId },
            content: [{ type: 'text', text: started ? FORKED_CLOSER_TEXT.started : FORKED_CLOSER_TEXT.notStarted }],
          },
          error: started
            ? { name: 'ToolOutcomeUnknownError', code: TOOL_OUTCOME_UNKNOWN }
            : { name: 'ToolNotStartedError', code: TOOL_NOT_STARTED },
        },
        surfaceOp: 'append',
        ...started ? { sourceEventSeqs: [entry.callSeq] } : {},
      })
    }
    return results
  }
}

/**
 * Synthetic events that close an open tail turn with the `forked` cause.
 * @param {readonly object[]} events - the prefix to scan, sequence-contiguous.
 * @returns closer events, in order; empty when the prefix ends on a balanced turn.
 */
export function forkedTurnClosers(events) {
  let openTurn = null
  let openStep = null
  const recovery = new ToolCallRecovery()
  for (const event of events) {
    recovery.observe(event)
    switch (event.type) {
      case 'turn/start':
        openTurn = event.data.turn
        openStep = null
        break
      case 'turn/end':
        openTurn = null
        openStep = null
        break
      case 'step/start':
        openStep = event.data.step
        break
      case 'step/end':
        openStep = null
        break
      default:
        break
    }
  }

  const last = events.length === 0 ? undefined : events[events.length - 1]
  if (openTurn === null || last === undefined) return []

  const closers = recovery.results()
  let seq = last.seq + closers.length + 1
  const time = last.time
  if (openStep !== null) {
    closers.push({ type: 'step/end', seq: seq++, time, data: { turn: openTurn, step: openStep } })
  }
  closers.push({ type: 'turn/end', seq: seq++, time, data: { turn: openTurn, reason: { kind: 'forked' } } })
  return closers
}

/**
 * Copy an inclusive event prefix, mark its inherited cut, and close its open tail.
 *
 * The caller validates that `boundary` is an existing seq in `events`.
 * @param {readonly object[]} events - source log with contiguous seqs from zero.
 * @param {number} boundary - inclusive source event seq the child inherits through.
 * @returns {object[]} the source prefix, the `session/end-seed` marker, then closers.
 */
export function buildForkSeed(events, boundary) {
  const prefix = events.slice(0, boundary + 1)
  prefix.push({
    type: 'session/end-seed',
    seq: boundary + 1,
    time: events[boundary].time,
    data: { inherited: true },
  })
  return prefix.concat(forkedTurnClosers(prefix))
}
