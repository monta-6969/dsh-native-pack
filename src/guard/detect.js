/**
 * Recognition of model-visible payloads that providers reject.
 *
 * A `user/message` whose content array is empty is a legal durable record: the
 * retry continuation writes exactly that to resume a failed generation. It is
 * not a legal *wire* message. A lenient gateway drops the turn; a strict one
 * rejects the whole request with
 * `messages: Validation error: message content cannot be empty`. Because the
 * record stays on the surface, and the surface is the single source of derived
 * history, every later request of that session carries the same empty payload
 * and fails the same way.
 *
 * @module dsh-native-pack/guard/detect
 */

/** Whether a value is a plain record rather than an array or scalar. */
export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Concatenate a content array's text blocks the way an adapter serializer would. */
export function flattenText(content) {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * Whether one user message would serialize to an empty payload.
 *
 * An image or attachment block keeps a message meaningful, so only content that
 * carries nothing but empty text counts.
 *
 * @param message - one message as it appears in the session log.
 * @returns true when the provider would receive no content at all.
 */
export function isEmptyUserPayload(message) {
  if (!isRecord(message) || message.role !== 'user') return false
  const content = message.content
  if (typeof content === 'string') return content.length === 0
  if (!Array.isArray(content)) return false
  if (content.length === 0) return true
  if (content.some(block => !isRecord(block) || block.type !== 'text')) return false
  return flattenText(content).length === 0
}

/**
 * Deterministic identity for a replacement message, so replaying the same log
 * twice produces the same record rather than fresh identities.
 * @param originalId - identity of the shadowed message, when it has one.
 * @param seq - sequence number of the shadowed event.
 * @returns a stable message id for the replacement.
 */
export function guardMessageId(originalId, seq) {
  const base = typeof originalId === 'string' && originalId.length > 0 ? originalId : 'anonymous'
  return `empty-message-guard-${seq}-${base.slice(0, 8)}`
}
