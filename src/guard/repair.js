/**
 * Repair a session whose model-visible surface carries an empty user payload.
 *
 * The repair is a surface `replace` over exactly the offending node — the same
 * operation compaction already uses. It commits one `user/message` that shadows
 * the empty record, so every later request, and every replay, resume, and fork
 * of the log, sees a message the provider accepts. The original event stays in
 * the log untouched; nothing is rewritten in place.
 *
 * @module dsh-native-pack/guard/repair
 */

import { guardMessageId, isEmptyUserPayload, isRecord } from './detect.js'

/** Whether a surface event already encodes a replacement rather than an append. */
function isReplacement(event) {
  return isRecord(event?.surfaceOp) && event.surfaceOp.op === 'replace'
}

/**
 * Find the empty user payloads currently visible on the model surface.
 *
 * Only append-origin nodes are considered: a node a previous repair already
 * shadowed is no longer read by the provider, and rewriting a replacement would
 * chain repairs instead of settling on one.
 *
 * @param session - live session whose surface is inspected.
 * @returns offending surface nodes in model-visible order, each as `{ seq, event }`.
 */
export function findEmptyPayloads(session) {
  const found = []
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event === undefined || event.type !== 'user/message') continue
    if (isReplacement(event)) continue
    if (!isEmptyUserPayload(event.data)) continue
    found.push({ seq, event })
  }
  return found
}

/**
 * Build the replacement message standing in for one empty payload.
 * @param original - the shadowed message.
 * @param seq - sequence number of the shadowed event.
 * @param placeholder - text the replacement carries.
 * @returns a complete user message ready to append.
 */
function replacementMessage(original, seq, placeholder) {
  return {
    id: guardMessageId(original.id, seq),
    role: 'user',
    content: [{ type: 'text', text: placeholder }],
    source: {
      kind: 'empty-message-guard',
      shadowedSeq: seq,
      ...(typeof original?.source?.kind === 'string' ? { shadowedSource: original.source.kind } : {}),
    },
  }
}

/**
 * Commit one replacement per offending node.
 *
 * `sourceEventSeqs` must name every shadowed surface node, which for a
 * single-node replacement is exactly that node's sequence number.
 *
 * @param session - live session to repair.
 * @param targets - offending nodes reported by {@link findEmptyPayloads}.
 * @param placeholder - text each replacement carries.
 * @returns the committed replacement events.
 */
export function repairEmptyPayloads(session, targets, placeholder) {
  const committed = []
  for (const { seq, event } of targets) {
    committed.push(session.append(
      'user/message',
      replacementMessage(event.data, seq, placeholder),
      { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
    ))
  }
  return committed
}
