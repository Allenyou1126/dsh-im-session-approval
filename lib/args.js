/**
 * Tool-argument extraction for the approval card.
 *
 * `ApprovalRequestEvent` carries no arguments. When it carries a `callId`, the
 * requesting session's derived LLM history still contains the assistant
 * `tool-call` block, whose `arguments` field is the raw JSON string the model
 * produced. Reading that history is the supported way to show the user what
 * they are approving without changing the approval seam.
 *
 * Everything here is best-effort: a missing callId, an evicted history, or a
 * malformed payload degrades to "arguments unavailable" and never blocks the
 * approval itself.
 */
const SENSITIVE_KEY = /token|secret|password|passwd|api[-_]?key|authorization|cookie/i
const REDACTED = '[redacted]'
const MAX_DEPTH = 8
const MAX_ITEMS = 100

/**
 * Find the assistant `tool-call` block with one id in a session's derived history.
 * @param {{ deriveMessages?: () => unknown } | undefined} session - requesting agent session.
 * @param {string | undefined} callId - tool-call id from the approval request.
 * @returns {{ type: 'tool-call', id: string, name?: string, arguments?: unknown } | undefined} the block, if found.
 */
export function findToolCall(session, callId) {
  if (typeof callId !== 'string' || callId.length === 0) return undefined
  if (session === null || session === undefined || typeof session.deriveMessages !== 'function') return undefined
  let messages
  try {
    messages = session.deriveMessages()
  } catch {
    return undefined
  }
  if (!Array.isArray(messages)) return undefined
  let found
  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block !== null && typeof block === 'object'
        && block.type === 'tool-call' && block.id === callId) {
        // Providers can synthesize/reuse ids. The newest block is the call the
        // current approval belongs to, so keep looking instead of returning the
        // first historical match.
        found = block
      }
    }
  }
  return found
}

/**
 * Recursively redact values under sensitive-looking object keys.
 * @param {unknown} value - parsed JSON value.
 * @param {number} depth - current recursion depth.
 * @param {{ redacted: boolean, truncated: boolean }} state - accumulated flags.
 * @returns {unknown} redacted value.
 */
function redactValue(value, depth, state) {
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) {
    state.truncated = true
    return '[truncated]'
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ITEMS) state.truncated = true
    return value.slice(0, MAX_ITEMS).map(item => redactValue(item, depth + 1, state))
  }
  const out = {}
  let index = 0
  for (const [key, item] of Object.entries(value)) {
    if (index++ >= MAX_ITEMS) {
      state.truncated = true
      break
    }
    if (SENSITIVE_KEY.test(key)) {
      state.redacted = true
      out[key] = REDACTED
    } else {
      out[key] = redactValue(item, depth + 1, state)
    }
  }
  return out
}

/**
 * Render the arguments of one tool call for a card.
 *
 * Valid JSON is pretty-printed (and redacted by default); anything else is
 * kept as text. The result is bounded by `maxChars` so a large payload cannot
 * make the card unrenderable.
 *
 * @param {{ deriveMessages?: () => unknown } | undefined} session - requesting agent session.
 * @param {string | undefined} callId - tool-call id from the approval request.
 * @param {{ maxChars?: number, redact?: boolean }} [options] - rendering options.
 * @returns {{ available: false, reason: 'missing-call-id' | 'not-found' }
 *   | { available: true, text: string, lang: 'json' | 'text', truncated: boolean, redacted: boolean }} rendered result.
 */
export function renderArgs(session, callId, options = {}) {
  if (typeof callId !== 'string' || callId.length === 0) {
    return { available: false, reason: 'missing-call-id' }
  }
  const call = findToolCall(session, callId)
  if (call === undefined || typeof call.arguments !== 'string') {
    return { available: false, reason: 'not-found' }
  }

  const raw = call.arguments
  const state = { redacted: false, truncated: false }
  let text = raw
  let lang = 'text'
  try {
    const parsed = JSON.parse(raw)
    text = JSON.stringify(options.redact === false ? parsed : redactValue(parsed, 0, state), null, 2) ?? raw
    lang = 'json'
  } catch {
    text = raw
    lang = 'text'
  }

  const requested = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : 4096
  if (text.length > requested) {
    text = `${text.slice(0, requested)}\n… (truncated)`
    state.truncated = true
  }

  return {
    available: true,
    text,
    lang,
    truncated: state.truncated,
    redacted: state.redacted,
  }
}
