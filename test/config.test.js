import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, parseConfig } from '../lib/config.js'

test('missing, null, and empty config use the documented defaults', () => {
  assert.deepEqual(parseConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(parseConfig(null), DEFAULT_CONFIG)
  assert.deepEqual(parseConfig({}), DEFAULT_CONFIG)
})

test('partial overrides merge with defaults, including nested labels and args', () => {
  const config = parseConfig({
    timeoutMs: 1500,
    labels: { allow: '同意' },
    args: { maxChars: 512 },
  })
  assert.equal(config.timeoutMs, 1500)
  assert.equal(config.labels.allow, '同意')
  assert.equal(config.labels.reject, '拒绝')
  assert.equal(config.args.maxChars, 512)
  assert.equal(config.args.enabled, true)
  assert.equal(config.args.redact, true)
  assert.equal(config.args.showInGroups, false)
})

test('the documented enums and booleans are accepted', () => {
  const config = parseConfig({
    enabled: false,
    onTimeout: 'cancelled',
    allowGroups: true,
    approvers: 'any-admitted',
    fallback: 'next',
    quoteTrigger: false,
    statusMessage: false,
  })
  assert.equal(config.enabled, false)
  assert.equal(config.onTimeout, 'cancelled')
  assert.equal(config.allowGroups, true)
  assert.equal(config.approvers, 'any-admitted')
  assert.equal(config.fallback, 'next')
  assert.equal(config.quoteTrigger, false)
  assert.equal(config.statusMessage, false)
})

test('approvers accepts trigger-sender, any-admitted, or a non-empty user array', () => {
  assert.equal(parseConfig({ approvers: 'trigger-sender' }).approvers, 'trigger-sender')
  assert.deepEqual(parseConfig({ approvers: ['u-1', 'u-2'] }).approvers, ['u-1', 'u-2'])
  assert.throws(() => parseConfig({ approvers: 'everyone' }), /approvers/)
  assert.throws(() => parseConfig({ approvers: [] }), /approvers/)
  assert.throws(() => parseConfig({ approvers: [''] }), /approvers\[0\]/)
  assert.throws(() => parseConfig({ approvers: [1] }), /approvers\[0\]/)
})

test('approver user ids are trimmed before use', () => {
  assert.deepEqual(parseConfig({ approvers: [' u-1 ', 'u-2\t'] }).approvers, ['u-1', 'u-2'])
})

test('unknown top-level and nested fields fail with their path', () => {
  assert.throws(() => parseConfig({ nope: true }), /unknown field "nope"/)
  assert.throws(() => parseConfig({ args: { nope: true } }), /args: unknown field "nope"/)
  assert.throws(() => parseConfig({ labels: { nope: 'x' } }), /labels: unknown field "nope"/)
})

test('types and ranges are validated', () => {
  assert.throws(() => parseConfig({ enabled: 'yes' }), /enabled must be a boolean/)
  assert.throws(() => parseConfig({ timeoutMs: 0 }), /timeoutMs/)
  assert.throws(() => parseConfig({ timeoutMs: 3600001 }), /timeoutMs/)
  assert.throws(() => parseConfig({ timeoutMs: 1.5 }), /timeoutMs/)
  assert.throws(() => parseConfig({ onTimeout: 'later' }), /onTimeout/)
  assert.throws(() => parseConfig({ fallback: 'web' }), /fallback/)
  assert.throws(() => parseConfig({ maxPending: 0 }), /maxPending/)
  assert.throws(() => parseConfig({ maxPending: 65 }), /maxPending/)
  assert.throws(() => parseConfig({ title: ' ' }), /title/)
  assert.throws(() => parseConfig({ labels: { allow: '' } }), /labels\.allow/)
  assert.throws(() => parseConfig({ args: { maxChars: 128 } }), /args\.maxChars/)
  assert.throws(() => parseConfig({ args: { maxChars: 20000 } }), /args\.maxChars/)
  assert.throws(() => parseConfig({ args: { enabled: 1 } }), /args\.enabled/)
})

test('user arrays are copied so later caller mutation cannot change the parsed config', () => {
  const approvers = ['u-1']
  const config = parseConfig({ approvers })
  approvers.push('u-2')
  assert.deepEqual(config.approvers, ['u-1'])
})
