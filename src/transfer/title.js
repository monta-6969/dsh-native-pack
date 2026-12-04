/**
 * Port of the shipped session-title normalization used by the official
 * `SessionTitleService.rename` and by the imported-title path.
 *
 * A carried Session's title is written directly to the log as a fallback when
 * the title service is unavailable; that fallback must obey the same rules as
 * the service, or it can smuggle control characters, newlines or an unbounded
 * title into a log that the service would have normalized.
 *
 * @module dsh-native-pack/transfer/title
 */

/** Operating-system-command escape sequences, including unterminated tails. */
const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu
/** Control-sequence-introducer escapes such as SGR color codes. */
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu
/** Remaining two-byte ESC control sequences. */
const ESC_SEQUENCE = /\u001B[@-_]/gu
/** Non-whitespace C0/C1 control characters. */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu
/** Directional and invisible controls that can make a displayed title deceptive. */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu

/** Default budget when the session-title service does not expose its config. */
export const DEFAULT_TITLE_MAX_BYTES = 80

/** Remove controls and produce one trimmed, whitespace-normalized line. */
function cleanTitleText(input) {
  return input
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Truncate to a UTF-8 byte budget without splitting a code point.
 * @param {string} input - normalized title text.
 * @param {number} maxBytes - positive byte budget.
 * @returns {string} the longest leading code-point prefix within the budget.
 */
export function truncateTitleUtf8(input, maxBytes) {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let used = 0
  let output = ''
  for (const character of input) {
    const bytes = Buffer.byteLength(character, 'utf8')
    if (used + bytes > maxBytes) break
    output += character
    used += bytes
  }
  return output
}

/**
 * Normalize one title exactly like the session-title service.
 * @param {string} input - untrusted title text.
 * @param {number} [maxBytes] - positive byte budget.
 * @returns {string} a terminal-safe one-line title, possibly empty after sanitization.
 */
export function normalizeSessionTitle(input, maxBytes = DEFAULT_TITLE_MAX_BYTES) {
  const budget = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_TITLE_MAX_BYTES
  return truncateTitleUtf8(cleanTitleText(String(input)), budget).trimEnd()
}
