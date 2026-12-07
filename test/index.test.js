import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, inject, name } from '../index.js'

function fakeContext() {
  const handlers = []
  const effects = []
  const logs = { info: [], warn: [] }
  const im = {
    sessions: {
      of() { return undefined },
      trigger() { return undefined },
    },
    chat() { return undefined },
    async send() { throw new Error('unexpected send') },
  }
  return {
    handlers,
    effects,
    logs,
    im,
    on(event, handler, options) {
      handlers.push({ event, handler, options })
      return () => {}
    },
    effect(fn, label) {
      effects.push({ fn, label })
      return () => {}
    },
    logger: {
      info(...args) { logs.info.push(args) },
      warn(...args) { logs.warn.push(args) },
    },
  }
}

test('the bundle exports the expected plugin identity', () => {
  assert.equal(name, 'im-session-approval')
  assert.deepEqual(inject, ['im'])
})

test('a disabled row registers no listeners and logs disabled', () => {
  const ctx = fakeContext()
  apply(ctx, { enabled: false })
  assert.deepEqual(ctx.handlers, [])
  assert.deepEqual(ctx.effects, [])
  assert.ok(ctx.logs.info.some(args => String(args[0]).includes('disabled')))
})

test('a valid row registers prepended approval, button, and audit listeners plus cleanup', () => {
  const ctx = fakeContext()
  apply(ctx, {})
  assert.equal(ctx.handlers.length, 3)
  const approval = ctx.handlers.find(entry => entry.event === 'approval/request')
  const button = ctx.handlers.find(entry => entry.event === 'im/button')
  const audit = ctx.handlers.find(entry => entry.event === 'session/event')
  assert.deepEqual(approval.options, { prepend: true })
  assert.equal(button.options, undefined)
  assert.equal(audit.options, undefined)
  assert.equal(ctx.effects.length, 1)
  assert.equal(typeof ctx.effects[0].fn, 'function')
  assert.equal(typeof ctx.effects[0].fn(), 'function')
  assert.ok(ctx.logs.info.some(args => String(args[0]).includes('active')))
})

test('the approval listener delegates through the bridge', async () => {
  const ctx = fakeContext()
  apply(ctx, {})
  const handler = ctx.handlers.find(entry => entry.event === 'approval/request').handler
  const req = {
    agent: { session: { id: 'not-hosted', deriveMessages: () => [] } },
    toolName: 'bash',
  }
  assert.equal(await handler(req, async () => 'next-sentinel'), 'next-sentinel')
})

test('the button listener ignores unknown ids without throwing', () => {
  const ctx = fakeContext()
  apply(ctx, {})
  const handler = ctx.handlers.find(entry => entry.event === 'im/button').handler
  assert.doesNotThrow(() => handler({ id: 'not-ours' }))
})

test('an invalid config fails activation before registering anything', () => {
  const ctx = fakeContext()
  assert.throws(() => apply(ctx, { timeoutMs: 1 }), /timeoutMs/)
  assert.deepEqual(ctx.handlers, [])
  assert.deepEqual(ctx.effects, [])
})

test('the effect cleanup disposes the bridge without throwing', () => {
  const ctx = fakeContext()
  apply(ctx, {})
  const cleanup = ctx.effects[0].fn()
  assert.equal(typeof cleanup, 'function')
  assert.doesNotThrow(() => cleanup())
})
