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

test('claimToken appends a per-request nonce even when the base token is free', () => {
  const base = tokenFor('sid-1', 'call-1')
  const token = claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: () => false,
    random: (bytes) => 'c'.repeat(bytes * 2),
  })
  assert.equal(token, `${base}cccccccc`)
  assert.equal(token.length, 24)
  assert.match(token, /^[a-z0-9]{24}$/)
})

test('claimToken gives repeated callIds different tokens when the nonce source varies', () => {
  const values = ['cccccccc', 'dddddddd']
  let index = 0
  const random = () => values[index++]
  const base = tokenFor('sid-1', 'call-1')
  const first = claimToken({ sessionId: 'sid-1', callId: 'call-1', isTaken: () => false, random })
  const second = claimToken({ sessionId: 'sid-1', callId: 'call-1', isTaken: () => false, random })
  assert.equal(first, `${base}cccccccc`)
  assert.equal(second, `${base}dddddddd`)
  assert.notEqual(first, second)
})

test('claimToken uses the approval audit id without randomness', () => {
  const expected = createHash('sha256').update('audit-1').digest('hex').slice(0, 16)
  const token = claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    auditId: 'audit-1',
    isTaken: () => false,
    random: () => { throw new Error('random must not run for an audit id') },
  })
  assert.equal(token, expected)
  assert.equal(token.length, 16)
})

test('claimToken retries the nonce on collision', () => {
  const base = tokenFor('sid-1', 'call-1')
  const values = ['cccccccc', 'dddddddd']
  let index = 0
  const token = claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: (candidate) => candidate === `${base}cccccccc`,
    random: () => values[index++],
  })
  assert.equal(token, `${base}dddddddd`)
  assert.equal(token.length, 24)
  assert.match(token, /^[a-z0-9]{24}$/)
})

test('claimToken throws TokenCollisionError when every candidate is taken', () => {
  assert.throws(() => claimToken({
    sessionId: 'sid-1',
    callId: 'call-1',
    isTaken: () => true,
    random: (bytes) => 'd'.repeat(bytes * 2),
  }), TokenCollisionError)
})
