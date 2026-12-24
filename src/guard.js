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
 * The empty retry record is *legal durably*: the shipped
 * `dsh-api-session-controller` `conversationContinuation` projection admits a
 * turn only for an append-origin `user/message` with `source.kind === 'retry'`
 * and `content.length === 0`, and the chat UI draws exactly that record as the
 * hidden retry trigger. Rewriting the message the loop persists therefore
 * makes a second failure unretryable. So the log and the surface keep the retry
 * record byte-for-byte, and only the provider request is repaired:
 *
 * - The guard listens on the `llm/stream` waterfall. It never mutates the
 *   incoming options (a loop-built request is deep-frozen); when the request
 *   carries an empty user payload it builds a copy whose `messages` substitute a
 *   placeholder for each empty entry, marks that copy, and sends the copy
 *   through the ordinary waterfall again (`ctx.llm.stream(copy)`). The original
 *   request, the session log and the surface are untouched.
 * - Both entry points the loop uses — `llm.stream(request)` and
 *   `preparedCall.stream(request)` (the normal path when an adapter exists) —
 *   pass through this waterfall (`dsh-llm/src/index.ts:1165-1179`,
 *   `dsh-agent-loop/src/agent.ts:472`), so one listener covers them all. The
 *   same request-boundary re-dispatch pattern is used by `llm-rescue` for a
 *   missing provider.
 *
 * Repairing only the request is idempotent: the placeholder is not empty, so a
 * re-entered request (or a later request that already carries the placeholder)
 * passes straight through. A request without empty payloads is forwarded as the
 * exact original object (`next()`), without copying or re-dispatch.
 *
 * @module dsh-native-pack/guard
 */

import { guardMessageId, isEmptyUserPayload, isRecord } from './guard/detect.js'

/** Placeholder the repaired request carries when the operator configures none. */
const DEFAULT_PLACEHOLDER = '(the retried prompt was empty; continue the previous task)'

/** @type {string} */
const name = 'empty-message-guard'

/**
 * Marker on a request copy this guard already repaired, so the re-entered
 * waterfall settles instead of copying again. Non-enumerable: it is internal
 * bookkeeping, not a request field any adapter or log should see.
 */
const WIRE_REPAIRED = Symbol('dsh-native-pack.empty-message-guard.wire-repaired')

/**
 * Service names this plugin needs before it may activate.
 * `llm` owns the `llm/stream` waterfall; the guard no longer touches session
 * state, so it does not need `agents`.
 */
export const inject = ['llm']

/**
 * Plugin row configuration.
 *
 * @typedef {object} Config
 * @property {boolean} [enabled] - turn the guard off without uninstalling it.
 * @property {string} [placeholder] - text a repaired request payload carries.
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
 * Build the message that stands in for one empty payload in the repaired
 * request copy. It exists only on the wire: the durable retry record keeps its
 * own id, source and empty content.
 * @param {object} original - the empty user message.
 * @param {number} index - position in the message list (identity salt).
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
 * Replace every empty user payload in a message list, returning a new list.
 *
 * This function is pure and never writes to the session: its output is only
 * ever used as the `messages` of the request copy sent to the model. Non-empty
 * messages are returned by identity, and a list without empty payloads is
 * returned unchanged.
 * @param {readonly object[]} messages - a request's model-visible messages.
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
 * `llm/stream` waterfall of every model call (main loop, `/compact` summary,
 * retries). Registered without `prepend`: request-routing listeners such as
 * `llm-rescue` still see the request first, as before.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @param {Config} config - row config.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config ?? {})

  ctx.on('llm/stream', (options, next) => {
    if (!settings.enabled || !isRecord(options) || options[WIRE_REPAIRED] === true) return next()
    const wire = repairMessages(options.messages, settings.placeholder)
    if (wire.repaired === 0) return next()
    if (typeof ctx.llm?.stream !== 'function') {
      // Cannot hand the repaired copy to the runtime; forward the original so
      // the framework reports its own request error rather than swallowing it.
      ctx.logger?.warn?.('empty-message-guard: llm service is unavailable; the request was left unrepaired')
      return next()
    }
    const copy = { ...options, messages: wire.messages }
    Object.defineProperty(copy, WIRE_REPAIRED, { value: true, enumerable: false })
    if (settings.logRepairs) {
      ctx.logger?.info?.(
        'empty-message-guard: session %s — %d empty user payload(s) replaced at the request boundary',
        options.sessionId ?? 'unknown',
        wire.repaired,
      )
    }
    return ctx.llm.stream(copy)
  })
}

export { isEmptyUserPayload } from './guard/detect.js'
