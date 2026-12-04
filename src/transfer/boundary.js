/**
 * Boundary selection for a context carry-over, ported from the shipped
 * `dsh-api-session-controller/src/commands.ts`.
 *
 * The carried cut is the latest *completed turn* prefix, plus any standalone
 * events that landed after that turn ended but before the next turn begins:
 * replies, renames, preset selections, and queued-input splices are part of the
 * conversation a person expects to see continued, while a turn that is still
 * open must not be cut through — its tool calls have no results yet, which is
 * exactly what the seed's synthetic closers exist to repair.
 *
 * @module dsh-native-pack/transfer/boundary
 */

/**
 * Resolve the latest completed-turn prefix.
 * @param {readonly {type: string, seq: number, surfaceOp?: string}[]} events - committed events in seq order.
 * @returns the inclusive seq to inherit through, or undefined when no turn has completed.
 */
export function latestCompletedPrefixBoundary(events) {
  let boundary = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'turn/end') {
      boundary = events[index].seq
      break
    }
  }
  if (boundary < 0) return undefined
  // Include trailing events that belong to no new turn: a later turn/start, an
  // appended user message, or an inbox splice would make the cut a mid-turn one.
  for (const next of events.slice(boundary + 1)) {
    if (next.type === 'turn/start'
      || (next.type === 'user/message' && next.surfaceOp === 'append')
      || next.type === 'agent/inbox/spliced') break
    boundary = next.seq
  }
  return boundary
}
