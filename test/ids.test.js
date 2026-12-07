import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  TokenCollisionError,
  buttonId,
  claimToken,
  parseButtonId,
  tokenFor,
} from '../lib/ids.js'

test('tokenFor hashes sessionId and callId deterministically', () => {
  const expected = createHash('sha256')
    .update('sid-1\0call-1')
    .digest('hex')
    .slice(0, 16)
  assert.equal(tokenFor('sid-1', 'call-1'), expected)
  assert.equal(tokenFor('sid-1', 'call-1'), expected)
  assert.notEqual(tokenFor('sid-2', 'call-1'), expected)
  assert.notEqual(tokenFor('sid-1', 'call-2'), expected)
})

test('tokenFor uses the injected random source when there is no callId', () => {
  assert.equal(tokenFor('sid-1', undefined, { random: (bytes) => 'a'.repeat(bytes * 2) }), 'aaaaaaaaaaaaaaaa')
  assert.equal(tokenFor('sid-1', '', { random: (bytes) => 'b'.repeat(bytes * 2) }), 'bbbbbbbbbbbbbbbb')
})

test('buttonId and parseButtonId round-trip the two decisions', () => {
  const token = '0123456789abcdef'
  assert.equal(buttonId(token, 'allow'), 'apv_0123456789abcdef_allow')
  assert.equal(buttonId(token, 'reject'), 'apv_0123456789abcdef_reject')
  assert.deepEqual(parseButtonId('apv_0123456789abcdef_allow'), { token, decision: 'allow' })
  assert.deepEqual(parseButtonId('apv_0123456789abcdef_reject'), { token, decision: 'reject' })
  assert.equal(parseButtonId('apv_0123456789abcdef_maybe'), undefined)
  assert.equal(parseButtonId('other_0123456789abcdef_allow'), undefined)
  assert.equal(parseButtonId('apv_short_allow'), undefined)
  assert.equal(parseButtonId(undefined), undefined)
})

test('buttonId rejects a token that would break the wire id', () => {
  assert.throws(() => buttonId('UPPER', 'allow'), /token/)
  assert.throws(() => buttonId('short', 'reject'), /token/)
})

test('claimToken returns the base token when it is free', () => {
  assert.equal(claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: () => false,
  }), tokenFor('sid-1', 'call-1'))
})

test('claimToken appends a random nonce on collision', () => {
  const base = tokenFor('sid-1', 'call-1')
  const token = claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: (candidate) => candidate === base,
    random: (bytes) => 'c'.repeat(bytes * 2),
  })
  assert.notEqual(token, base)
  assert.equal(token.length, 16)
  assert.match(token, /^[a-z0-9]{16}$/)
})

test('claimToken throws TokenCollisionError when every candidate is taken', () => {
  assert.throws(() => claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: () => true,
    random: (bytes) => 'd'.repeat(bytes * 2),
  }), TokenCollisionError)
})
