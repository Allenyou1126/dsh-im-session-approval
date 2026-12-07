/**
 * Approval token and button-id helpers.
 *
 * The approval seam does NOT expose the audit `ApprovalRequestId` on the
 * dispatched event. It does expose an optional `callId`; when present we
 * derive a deterministic short token from the session and tool-call identity,
 * otherwise we generate a random token. The token only needs to correlate one
 * card with one pending request.
 */
import { createHash, randomBytes } from 'node:crypto'

/** Prefix of every action button this plugin publishes. */
export const BUTTON_PREFIX = 'apv_'

/** Token shape used by `buttonId`; 16–32 lowercase alphanumerics. */
export const TOKEN_PATTERN = /^[a-z0-9]{16,32}$/

const DECISIONS = new Set(['allow', 'reject'])

/** Raised when no unique token could be allocated after bounded retries. */
export class TokenCollisionError extends Error {
  /**
   * @param {string} [message] - diagnostic message.
   */
  constructor(message = 'could not allocate a unique approval token') {
    super(message)
    this.name = 'TokenCollisionError'
  }
}

/**
 * Produce a lowercase hex string of the requested byte length.
 * @param {number} bytes - byte count.
 * @param {(bytes: number) => string} [random] - injectable source; defaults to `randomBytes`.
 * @returns {string} `bytes * 2` hex characters.
 */
function randomHex(bytes, random = (count) => randomBytes(count).toString('hex')) {
  const value = random(bytes)
  if (typeof value !== 'string' || !/^[a-z0-9]+$/.test(value) || value.length !== bytes * 2) {
    throw new TypeError('random source must return a lowercase hex string of the requested length')
  }
  return value
}

/**
 * Derive the base token for one approval request.
 *
 * A `callId` is stable for the tool call, so hashing `sessionId + NUL + callId`
 * survives retries and avoids a random source. Without a callId there is no
 * stable identity to use, so the caller must supply/accept randomness.
 *
 * @param {string} sessionId - requesting agent session id.
 * @param {string | undefined} callId - optional tool-call id.
 * @param {{ random?: (bytes: number) => string }} [options] - test seam for randomness.
 * @returns {string} 16 lowercase hex characters.
 */
export function tokenFor(sessionId, callId, options = {}) {
  if (typeof callId === 'string' && callId.length > 0) {
    return createHash('sha256')
      .update(`${String(sessionId)}\0${callId}`)
      .digest('hex')
      .slice(0, 16)
  }
  return randomHex(8, options.random)
}

/**
 * Build the wire button id for a decision.
 * @param {string} token - token returned by {@link tokenFor} / {@link claimToken}.
 * @param {'allow' | 'reject'} decision - which button.
 * @returns {string} `apv_<token>_<decision>`.
 */
export function buttonId(token, decision) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) {
    throw new Error(`token must be 16-32 lowercase alphanumeric characters, got ${JSON.stringify(token)}`)
  }
  if (!DECISIONS.has(decision)) {
    throw new Error(`decision must be allow or reject, got ${JSON.stringify(decision)}`)
  }
  return `${BUTTON_PREFIX}${token}_${decision}`
}

/**
 * Parse a button id published by this plugin.
 * @param {unknown} id - the clicked button id.
 * @returns {{ token: string, decision: 'allow' | 'reject' } | undefined} parsed id, or undefined.
 */
export function parseButtonId(id) {
  if (typeof id !== 'string') return undefined
  const match = /^apv_([a-z0-9]{16,32})_(allow|reject)$/.exec(id)
  return match === null ? undefined : { token: match[1], decision: match[2] }
}

/**
 * Allocate a per-request token that the caller's pending map does not hold.
 *
 * When the approval audit id is available (from the `approval/asked` session
 * event), its hash is used directly: the service-generated id is unique per
 * request, so no random nonce is needed. Otherwise the callId hash is only a
 * stable prefix. DSH can synthesize duplicate tool-call ids (for example
 * `call-0` when a provider omits ids), so a fallback token appends an 8-hex
 * per-request nonce; after three collisions the caller should fail closed.
 *
 * @param {object} input - allocation input.
 * @param {string} input.sessionId - requesting agent session id.
 * @param {string | undefined} input.callId - optional tool-call id.
 * @param {string | undefined} input.auditId - optional `approval/asked` id.
 * @param {(token: string) => boolean} input.isTaken - pending-map membership test.
 * @param {(bytes: number) => string} [input.random] - test seam for randomness.
 * @returns {string} unique 24-character token.
 * @throws {TokenCollisionError} when every candidate is taken.
 */
export function claimToken({ sessionId, callId, auditId, isTaken, random }) {
  if (typeof isTaken !== 'function') throw new TypeError('isTaken must be a function')
  if (typeof auditId === 'string' && auditId.length > 0) {
    const base = createHash('sha256').update(auditId).digest('hex').slice(0, 16)
    if (!isTaken(base)) return base
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = `${base}${randomHex(4, random)}`
      if (!isTaken(candidate)) return candidate
    }
    throw new TokenCollisionError()
  }
  const base = tokenFor(sessionId, callId, { random })
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = `${base}${randomHex(4, random)}`
    if (!isTaken(candidate)) return candidate
  }
  throw new TokenCollisionError()
}
