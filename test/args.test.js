import test from 'node:test'
import assert from 'node:assert/strict'
import { findToolCall, renderArgs } from '../lib/args.js'

function assistant(...content) {
  return { role: 'assistant', content }
}

function toolCall(id, name, args) {
  return { type: 'tool-call', id, name, arguments: args }
}

function fakeSession(messages, deriveError) {
  return {
    deriveMessages() {
      if (deriveError) throw deriveError
      return messages
    },
  }
}

test('findToolCall finds the assistant tool-call block by callId', () => {
  const session = fakeSession([
    { role: 'user', content: 'hi' },
    assistant({ type: 'text', text: 'checking' }, toolCall('call-1', 'bash', '{"command":"ls"}')),
  ])
  assert.deepEqual(findToolCall(session, 'call-1'), toolCall('call-1', 'bash', '{"command":"ls"}'))
  assert.equal(findToolCall(session, 'call-2'), undefined)
  assert.equal(findToolCall(session, undefined), undefined)
  assert.equal(findToolCall(session, ''), undefined)
})

test('findToolCall returns the newest matching block when a provider reuses an id', () => {
  const session = fakeSession([
    assistant(toolCall('call-0', 'bash', '{"v":1}')),
    assistant(toolCall('call-0', 'bash', '{"v":2}')),
  ])
  assert.equal(findToolCall(session, 'call-0').arguments, '{"v":2}')
})

test('findToolCall tolerates missing content, non-assistant messages, and deriveMessages throws', () => {
  assert.equal(findToolCall(fakeSession([assistant(undefined)])), undefined)
  assert.equal(findToolCall(fakeSession([{ role: 'user', content: [] }]), 'x'), undefined)
  assert.equal(findToolCall(fakeSession([], new Error('boom')), 'x'), undefined)
  assert.equal(findToolCall(undefined, 'x'), undefined)
  assert.equal(findToolCall({ deriveMessages: () => 'not-an-array' }, 'x'), undefined)
})

test('renderArgs pretty-prints JSON and redacts sensitive keys by default', () => {
  const session = fakeSession([
    assistant(toolCall('call-1', 'bash', '{"command":"ls","token":"secret"}')),
  ])
  const args = renderArgs(session, 'call-1')
  assert.equal(args.available, true)
  assert.equal(args.lang, 'json')
  assert.equal(args.redacted, true)
  assert.match(args.text, /"command": "ls"/)
  assert.match(args.text, /\[redacted\]/)
  assert.doesNotMatch(args.text, /secret/)
})

test('renderArgs can keep sensitive values when redaction is off', () => {
  const session = fakeSession([
    assistant(toolCall('call-1', 'bash', '{"token":"secret"}')),
  ])
  const args = renderArgs(session, 'call-1', { redact: false })
  assert.equal(args.available, true)
  assert.equal(args.redacted, false)
  assert.match(args.text, /secret/)
})

test('renderArgs keeps invalid JSON as text', () => {
  const session = fakeSession([
    assistant(toolCall('call-1', 'bash', 'not json {')),
  ])
  const args = renderArgs(session, 'call-1')
  assert.equal(args.available, true)
  assert.equal(args.lang, 'text')
  assert.equal(args.text, 'not json {')
})

test('renderArgs truncates a long payload', () => {
  const session = fakeSession([
    assistant(toolCall('call-1', 'bash', `{"value":"${'x'.repeat(200)}"}`)),
  ])
  const args = renderArgs(session, 'call-1', { maxChars: 20 })
  assert.equal(args.available, true)
  assert.equal(args.truncated, true)
  assert.match(args.text, /truncated/)
  assert.ok(args.text.length < 100)
})

test('renderArgs reports missing callId and not-found without throwing', () => {
  const session = fakeSession([])
  assert.deepEqual(renderArgs(session, undefined), { available: false, reason: 'missing-call-id' })
  assert.deepEqual(renderArgs(session, 'missing'), { available: false, reason: 'not-found' })
  assert.deepEqual(renderArgs(undefined, 'missing'), { available: false, reason: 'not-found' })
})

test('renderArgs treats a non-string arguments value as not-found', () => {
  const session = fakeSession([
    assistant({ type: 'tool-call', id: 'call-1', name: 'bash', arguments: { command: 'ls' } }),
  ])
  assert.deepEqual(renderArgs(session, 'call-1'), { available: false, reason: 'not-found' })
})
