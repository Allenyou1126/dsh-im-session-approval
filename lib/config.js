/**
 * Operator configuration for the IM approval bridge.
 *
 * The parser is deliberately dependency-free: the bundle has no runtime
 * dependencies and must validate the profile patch row before it registers
 * any listener. Every error names the YAML path so a failed activation is
 * actionable in the plugin manager.
 */

/** The complete default configuration. Frozen so callers cannot mutate the baseline. */
export const DEFAULT_CONFIG = deepFreeze({
  enabled: true,
  timeoutMs: 300000,
  onTimeout: 'unavailable',
  allowGroups: false,
  approvers: 'trigger-sender',
  fallback: 'unavailable',
  quoteTrigger: true,
  statusMessage: true,
  maxPending: 8,
  title: '需要审批',
  labels: {
    allow: '允许一次',
    reject: '拒绝',
  },
  args: {
    enabled: true,
    maxChars: 4096,
    redact: true,
    showInGroups: false,
  },
})

const TOP_FIELDS = new Set([
  'enabled', 'timeoutMs', 'onTimeout', 'allowGroups', 'approvers', 'fallback',
  'quoteTrigger', 'statusMessage', 'maxPending', 'title', 'labels', 'args',
])
const LABEL_FIELDS = new Set(['allow', 'reject'])
const ARG_FIELDS = new Set(['enabled', 'maxChars', 'redact', 'showInGroups'])
const ON_TIMEOUT = new Set(['unavailable', 'cancelled', 'rejected'])
const FALLBACK = new Set(['unavailable', 'next'])

/**
 * Deep-freeze a plain config tree.
 * @param {unknown} value - value to freeze.
 * @returns {unknown} the same value.
 */
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

/**
 * Whether a value is a plain object (not an array or null).
 * @param {unknown} value - value to test.
 * @returns {boolean} true for `{}`-shaped objects.
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Reject keys the schema does not know.
 * @param {Record<string, unknown>} object - object to inspect.
 * @param {Set<string>} allowed - accepted keys.
 * @param {string} path - diagnostic path.
 */
function assertKnownFields(object, allowed, path) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) throw new Error(`${path}: unknown field "${key}"`)
  }
}

/**
 * Read a non-empty string, trimming only to test emptiness.
 * @param {unknown} value - candidate.
 * @param {string} path - diagnostic path.
 * @returns {string} the original string.
 */
function nonEmptyString(value, path) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${path} must be a non-empty string`)
  }
  return value
}

/**
 * Read a boolean.
 * @param {unknown} value - candidate.
 * @param {string} path - diagnostic path.
 * @returns {boolean} the value.
 */
function booleanOf(value, path) {
  if (typeof value !== 'boolean') throw new Error(`${path} must be a boolean`)
  return value
}

/**
 * Read an integer in an inclusive range.
 * @param {unknown} value - candidate.
 * @param {number} min - inclusive lower bound.
 * @param {number} max - inclusive upper bound.
 * @param {string} path - diagnostic path.
 * @returns {number} the value.
 */
function integerInRange(value, min, max, path) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${path} must be an integer between ${min} and ${max}`)
  }
  return value
}

/**
 * Read one of a closed set of strings.
 * @param {unknown} value - candidate.
 * @param {Set<string>} allowed - accepted values.
 * @param {string} path - diagnostic path.
 * @returns {string} the value.
 */
function oneOf(value, allowed, path) {
  if (typeof value !== 'string' || !allowed.has(value)) {
    throw new Error(`${path} must be one of ${[...allowed].join(', ')}`)
  }
  return value
}

/**
 * Parse `approvers`: a fixed mode name, or a copied non-empty user-id array.
 * @param {unknown} value - candidate.
 * @returns {'trigger-sender' | 'any-admitted' | string[]} normalized value.
 */
function parseApprovers(value) {
  if (value === 'trigger-sender' || value === 'any-admitted') return value
  if (Array.isArray(value)) {
    if (value.length === 0) throw new Error('config.approvers must not be empty')
    return value.map((entry, index) => nonEmptyString(entry, `config.approvers[${index}]`).trim())
  }
  throw new Error('config.approvers must be trigger-sender, any-admitted, or a non-empty array of user ids')
}

/**
 * Parse `labels`, filling missing entries from the defaults.
 * @param {unknown} value - candidate.
 * @returns {{ allow: string, reject: string }} normalized labels.
 */
function parseLabels(value) {
  if (!isPlainObject(value)) throw new Error('config.labels must be an object')
  assertKnownFields(value, LABEL_FIELDS, 'config.labels')
  return {
    allow: value.allow === undefined ? DEFAULT_CONFIG.labels.allow : nonEmptyString(value.allow, 'config.labels.allow'),
    reject: value.reject === undefined ? DEFAULT_CONFIG.labels.reject : nonEmptyString(value.reject, 'config.labels.reject'),
  }
}

/**
 * Parse `args`, filling missing entries from the defaults.
 * @param {unknown} value - candidate.
 * @returns {{ enabled: boolean, maxChars: number, redact: boolean, showInGroups: boolean }} normalized args.
 */
function parseArgs(value) {
  if (!isPlainObject(value)) throw new Error('config.args must be an object')
  assertKnownFields(value, ARG_FIELDS, 'config.args')
  return {
    enabled: value.enabled === undefined
      ? DEFAULT_CONFIG.args.enabled
      : booleanOf(value.enabled, 'config.args.enabled'),
    maxChars: value.maxChars === undefined
      ? DEFAULT_CONFIG.args.maxChars
      : integerInRange(value.maxChars, 256, 16384, 'config.args.maxChars'),
    redact: value.redact === undefined
      ? DEFAULT_CONFIG.args.redact
      : booleanOf(value.redact, 'config.args.redact'),
    showInGroups: value.showInGroups === undefined
      ? DEFAULT_CONFIG.args.showInGroups
      : booleanOf(value.showInGroups, 'config.args.showInGroups'),
  }
}

/**
 * Validate and normalize the plugin config.
 *
 * `undefined`, `null`, and `{}` all mean "use the defaults"; a missing nested
 * object uses the nested defaults. Unknown fields are rejected instead of
 * silently ignored, because a misspelled security option would otherwise
 * activate a weaker policy.
 *
 * @param {unknown} raw - the profile patch row's `config`.
 * @returns {object} a frozen, fully populated config.
 * @throws {Error} when a field has the wrong type, range, or name.
 */
export function parseConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainObject(raw)) throw new Error('config must be an object')
  assertKnownFields(raw, TOP_FIELDS, 'config')

  const config = {
    enabled: raw.enabled === undefined ? DEFAULT_CONFIG.enabled : booleanOf(raw.enabled, 'config.enabled'),
    timeoutMs: raw.timeoutMs === undefined
      ? DEFAULT_CONFIG.timeoutMs
      : integerInRange(raw.timeoutMs, 1000, 3600000, 'config.timeoutMs'),
    onTimeout: raw.onTimeout === undefined
      ? DEFAULT_CONFIG.onTimeout
      : oneOf(raw.onTimeout, ON_TIMEOUT, 'config.onTimeout'),
    allowGroups: raw.allowGroups === undefined
      ? DEFAULT_CONFIG.allowGroups
      : booleanOf(raw.allowGroups, 'config.allowGroups'),
    approvers: raw.approvers === undefined ? DEFAULT_CONFIG.approvers : parseApprovers(raw.approvers),
    fallback: raw.fallback === undefined
      ? DEFAULT_CONFIG.fallback
      : oneOf(raw.fallback, FALLBACK, 'config.fallback'),
    quoteTrigger: raw.quoteTrigger === undefined
      ? DEFAULT_CONFIG.quoteTrigger
      : booleanOf(raw.quoteTrigger, 'config.quoteTrigger'),
    statusMessage: raw.statusMessage === undefined
      ? DEFAULT_CONFIG.statusMessage
      : booleanOf(raw.statusMessage, 'config.statusMessage'),
    maxPending: raw.maxPending === undefined
      ? DEFAULT_CONFIG.maxPending
      : integerInRange(raw.maxPending, 1, 64, 'config.maxPending'),
    title: raw.title === undefined ? DEFAULT_CONFIG.title : nonEmptyString(raw.title, 'config.title'),
    labels: raw.labels === undefined ? { ...DEFAULT_CONFIG.labels } : parseLabels(raw.labels),
    args: raw.args === undefined ? { ...DEFAULT_CONFIG.args } : parseArgs(raw.args),
  }
  return deepFreeze(config)
}
