import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ApprovalBridge } from '../lib/bridge.js'
import { CARD_TEXT_BUDGET_BYTES } from '../lib/card.js'
import { parseConfig } from '../lib/config.js'
import { buttonId, parseButtonId, tokenFor } from '../lib/ids.js'

const DIRECT_CHAT = {
  key: 'qq:app|user:u-1',
  ref: { id: 'user:u-1', type: 'direct' },
}
const GROUP_CHAT = {
  key: 'qq:app|group:g-1',
  ref: { id: 'group:g-1', type: 'group' },
}
const TRIGGER = {
  key: 'qq:app|m-1',
  chat: DIRECT_CHAT,
  sender: { id: 'u-1', name: 'Allen' },
}
const RECORD = {
  sessionId: 'im-sid-1',
  bindings: [{ chat: DIRECT_CHAT.key, writable: true, home: true }],
}
const GROUP_RECORD = {
  sessionId: 'im-sid-g',
  bindings: [{ chat: GROUP_CHAT.key, writable: true, home: true }],
}
const GROUP_TRIGGER = {
  key: 'qq:app|m-g',
  chat: GROUP_CHAT,
  sender: { id: 'u-1', name: 'Allen' },
}

const tick = () => new Promise(resolve => setImmediate(resolve))

function makeTimers() {
  let callback
  let handle
  return {
    setTimer(fn, ms) {
      callback = fn
      handle = { ms, unref() {} }
      return handle
    },
    clearTimer(candidate) {
      if (candidate === handle) {
        callback = undefined
        handle = undefined
      }
    },
    fire() {
      const current = callback
      callback = undefined
      handle = undefined
      current?.()
    },
    get armed() {
      return callback !== undefined
    },
  }
}

function makeIm({ record = RECORD, trigger = TRIGGER, chat = DIRECT_CHAT, sendImpl } = {}) {
  const calls = { of: [], trigger: [], chat: [], send: [] }
  const im = {
    sessions: {
      of(id) {
        calls.of.push(id)
        return record
      },
      trigger(id) {
        calls.trigger.push(id)
        return trigger
      },
    },
    chat(key) {
      calls.chat.push(key)
      return chat
    },
    async send(chatKey, content, options) {
      calls.send.push({ chat: chatKey, content, options })
      if (sendImpl !== undefined) {
        return await sendImpl({ chat: chatKey, content, options, call: calls.send.length })
      }
      return {
        status: 'confirmed',
        message: { key: `qq:app|card-${calls.send.length}` },
        report: { dropped: [] },
      }
    },
  }
  return { im, calls }
}

function sequenceRandom() {
  let next = 0
  return (bytes) => (next++).toString(16).padStart(bytes * 2, '0').slice(-bytes * 2)
}

function makeBridge({ config = {}, im = makeIm(), timers = makeTimers(), random = sequenceRandom(), logger } = {}) {
  const bridge = new ApprovalBridge({
    im: im.im,
    config: parseConfig(config),
    logger,
    random,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  })
  // The constructor accepts the timer functions directly; keep the fake available.
  return { bridge, calls: im.calls, timers }
}

function makeRequest({ sessionId = 'sid-1', callId = 'call-1', signal, messages = [] } = {}) {
  return {
    agent: {
      session: {
        id: sessionId,
        deriveMessages() {
          return messages
        },
      },
    },
    toolName: 'bash',
    ...(callId === null || callId === undefined ? {} : { callId }),
    reason: 'sandbox escalation',
    signal,
  }
}

function makeButton({
  decision = 'allow', token = `${tokenFor('sid-1', 'call-1')}00000000`, chat = DIRECT_CHAT.key,
  user = 'u-1', message = 'qq:app|card-1', session = 'im-sid-1',
} = {}) {
  return {
    id: buttonId(token, decision),
    chat: { key: chat },
    user: { id: user },
    ...(message === undefined ? {} : { message: { key: message } }),
    ...(session === undefined ? {} : { session }),
    raw: { referrer: { event_id: 'e-1' } },
    time: 0,
  }
}

function buttonIds(card) {
  const out = []
  const walk = (node) => {
    if (node.type === 'button') out.push({ id: node.attrs.id, label: textOf(node) })
    for (const child of node.children) walk(child)
  }
  walk(card)
  return out
}

function textOf(node) {
  if (node.type === 'text') return node.attrs.content
  return node.children.map(textOf).join('')
}

test('non-IM sessions delegate with next and never send', async () => {
  const { bridge, calls } = makeBridge({ im: makeIm({ record: null }) })
  const result = await bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  assert.equal(result, 'next-sentinel')
  assert.equal(calls.send.length, 0)
  assert.deepEqual(calls.of, ['sid-1'])
})

test('an IM C2C approval sends a card and a valid allow click resolves allowed-once', async () => {
  const { bridge, calls } = makeBridge()
  const controller = new AbortController()
  const resultPromise = bridge.handleApproval(makeRequest({ signal: controller.signal }), async () => 'next-sentinel')
  await tick()

  assert.deepEqual(calls.of, ['sid-1'])
  assert.deepEqual(calls.trigger, ['im-sid-1'])
  assert.equal(calls.send.length, 1)
  const [send] = calls.send
  assert.equal(send.chat, DIRECT_CHAT.key)
  assert.equal(send.options.session, 'im-sid-1')
  assert.equal(send.options.quote, TRIGGER.key)
  assert.equal(send.options.operationId, `im-approval:${tokenFor('sid-1', 'call-1')}00000000`)
  assert.equal(send.options.signal, controller.signal)

  const cardText = JSON.stringify(send.content)
  assert.match(cardText, /工具：bash/)
  assert.match(cardText, /原因：sandbox escalation/)
  assert.match(cardText, /审批人：Allen/)
  assert.deepEqual(buttonIds(send.content).map(button => button.id), [
    buttonId(`${tokenFor('sid-1', 'call-1')}00000000`, 'allow'),
    buttonId(`${tokenFor('sid-1', 'call-1')}00000000`, 'reject'),
  ])

  const clicked = await bridge.handleButton(makeButton())
  assert.equal(clicked, true)
  assert.equal(await resultPromise, 'allowed-once')
  assert.equal(calls.send.length, 2)
  assert.match(JSON.stringify(calls.send[1].content), /已允许一次/)
  assert.equal(calls.send[1].options.quote, 'qq:app|card-1')
  assert.deepEqual(calls.send[1].options.referrer, { event_id: 'e-1' })
  bridge.dispose()
})

test('a reject click resolves rejected and sends the reject status text', async () => {
  const { bridge, calls } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(await bridge.handleButton(makeButton({ decision: 'reject' })), true)
  assert.equal(await resultPromise, 'rejected')
  assert.match(JSON.stringify(calls.send[1].content), /已拒绝/)
  bridge.dispose()
})

test('wrong user, chat, message, and session clicks are ignored until a valid click', async () => {
  const { bridge } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()

  assert.equal(await bridge.handleButton(makeButton({ user: 'u-2' })), false)
  assert.equal(await bridge.handleButton(makeButton({ chat: 'qq:app|user:u-2' })), false)
  assert.equal(await bridge.handleButton(makeButton({ message: 'qq:app|other' })), false)
  assert.equal(await bridge.handleButton(makeButton({ session: 'im-other' })), false)
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('a duplicate click after the decision is ignored', async () => {
  const { bridge, calls } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  assert.equal(await bridge.handleButton(makeButton()), false)
  assert.equal(calls.send.length, 2)
  bridge.dispose()
})

test('abort while waiting resolves cancelled and late clicks are ignored', async () => {
  const { bridge } = makeBridge()
  const controller = new AbortController()
  const resultPromise = bridge.handleApproval(makeRequest({ signal: controller.signal }), async () => 'next-sentinel')
  await tick()
  controller.abort()
  assert.equal(await resultPromise, 'cancelled')
  assert.equal(await bridge.handleButton(makeButton()), false)
  bridge.dispose()
})

test('a timeout while the card send is in flight delegates to the Web UI', async () => {
  const timers = makeTimers()
  const deferred = Promise.withResolvers()
  const { bridge, calls } = makeBridge({
    timers,
    im: makeIm({
      sendImpl: ({ call }) => call === 1
        ? deferred.promise
        : { status: 'confirmed', message: { key: `qq:app|card-${call}` }, report: { dropped: [] } },
    }),
  })
  let nextCalls = 0
  const resultPromise = bridge.handleApproval(makeRequest(), async () => { nextCalls++; return 'next-sentinel' })
  await tick()
  assert.equal(calls.send.length, 1)
  timers.fire()
  deferred.resolve({ status: 'confirmed', message: { key: 'qq:app|card-1' }, report: { dropped: [] } })
  assert.equal(await resultPromise, 'next-sentinel')
  assert.equal(nextCalls, 1)
  assert.equal(calls.send.length, 2)
  assert.match(JSON.stringify(calls.send[1].content), /已转交 Web UI/)
  bridge.dispose()
})

test('an abort during a slow send leaves a cancellation status on the late card', async () => {
  const deferred = Promise.withResolvers()
  const controller = new AbortController()
  const { bridge, calls } = makeBridge({
    im: makeIm({
      sendImpl: ({ call }) => call === 1
        ? deferred.promise
        : { status: 'confirmed', message: { key: `qq:app|card-${call}` }, report: { dropped: [] } },
    }),
  })
  const resultPromise = bridge.handleApproval(makeRequest({ signal: controller.signal }), async () => 'next-sentinel')
  await tick()
  controller.abort()
  deferred.resolve({ status: 'confirmed', message: { key: 'qq:app|card-1' }, report: { dropped: [] } })
  assert.equal(await resultPromise, 'cancelled')
  await tick()
  assert.equal(calls.send.length, 2)
  assert.match(JSON.stringify(calls.send[1].content), /审批已取消/)
  bridge.dispose()
})

test('timeout uses onTimeout and late clicks are ignored', async () => {
  const timers = makeTimers()
  const { bridge } = makeBridge({ config: { timeoutMs: 1000, onTimeout: 'cancelled' }, timers })
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(timers.armed, true)
  timers.fire()
  assert.equal(await resultPromise, 'cancelled')
  assert.equal(await bridge.handleButton(makeButton()), false)
  bridge.dispose()
})

test('a send failure returns unavailable and leaves no pending work', async () => {
  const { bridge, calls } = makeBridge({ im: makeIm({ sendImpl: () => { throw new Error('offline') } }) })
  const result = await bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  assert.equal(result, 'unavailable')
  assert.equal(calls.send.length, 1)
  assert.equal(bridge.pendingCount, 0)
  bridge.dispose()
})

test('logs the platform error when a send result is failed', async () => {
  const warnings = []
  const { bridge } = makeBridge({
    logger: { warn: (...args) => warnings.push(args) },
    im: makeIm({ sendImpl: () => ({ status: 'failed', error: 'platform down' }) }),
  })
  assert.equal(await bridge.handleApproval(makeRequest(), async () => 'next-sentinel'), 'unavailable')
  assert.ok(warnings.some(args => JSON.stringify(args[1]).includes('platform down')))
  bridge.dispose()
})

test('a send failure with fallback next delegates to the remaining answerers', async () => {
  const { bridge } = makeBridge({
    config: { fallback: 'next' },
    im: makeIm({ sendImpl: () => ({ status: 'failed', error: 'refused' }) }),
  })
  assert.equal(await bridge.handleApproval(makeRequest(), async () => 'next-sentinel'), 'next-sentinel')
  assert.equal(bridge.pendingCount, 0)
  bridge.dispose()
})

test('confirmed but dropped buttons fail closed by default and ask for a retry', async () => {
  let nextCalls = 0
  const { bridge, calls } = makeBridge({
    im: makeIm({
      sendImpl: () => ({
        status: 'confirmed',
        message: { key: 'qq:app|card-1' },
        report: { dropped: [{ what: 'button:apv_0123456789abcdef_allow', reason: 'interaction-dropped' }] },
      }),
    }),
  })
  const result = await bridge.handleApproval(makeRequest(), async () => { nextCalls++; return 'next-sentinel' })
  assert.equal(result, 'unavailable')
  assert.equal(nextCalls, 0)
  assert.equal(calls.send.length, 2) // card + "buttons unavailable" status
  assert.match(JSON.stringify(calls.send[1].content), /请重新发起/)
  assert.match(JSON.stringify(calls.send[1].content), /markdown \+ keyboard/)
  assert.match(JSON.stringify(calls.send[1].content), /ctx\.imConnector\.update/)
  bridge.dispose()
})

test('confirmed but dropped buttons with fallback next delegate to the remaining answerers', async () => {
  let nextCalls = 0
  const { bridge, calls } = makeBridge({
    config: { fallback: 'next' },
    im: makeIm({
      sendImpl: () => ({
        status: 'confirmed',
        message: { key: 'qq:app|card-1' },
        report: { dropped: [{ what: 'button:apv_0123456789abcdef_allow', reason: 'interaction-dropped' }] },
      }),
    }),
  })
  const result = await bridge.handleApproval(makeRequest(), async () => { nextCalls++; return 'next-sentinel' })
  assert.equal(result, 'next-sentinel')
  assert.equal(nextCalls, 1)
  assert.equal(calls.send.length, 2)
  assert.match(JSON.stringify(calls.send[1].content), /已转交 Web UI/)
  bridge.dispose()
})

test('group chats are rejected by default and allowed when configured', async () => {
  const disabled = makeBridge({ im: makeIm({ record: GROUP_RECORD, trigger: GROUP_TRIGGER, chat: GROUP_CHAT }) })
  assert.equal(await disabled.bridge.handleApproval(makeRequest(), async () => 'next-sentinel'), 'unavailable')
  assert.equal(disabled.calls.send.length, 0)
  disabled.bridge.dispose()

  const enabled = makeBridge({
    config: { allowGroups: true },
    im: makeIm({ record: GROUP_RECORD, trigger: GROUP_TRIGGER, chat: GROUP_CHAT }),
  })
  const resultPromise = enabled.bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(enabled.calls.send[0].chat, GROUP_CHAT.key)
  assert.equal(await enabled.bridge.handleButton(makeButton({ chat: GROUP_CHAT.key, session: GROUP_RECORD.sessionId })), true)
  assert.equal(await resultPromise, 'allowed-once')
  enabled.bridge.dispose()
})

test('trigger-sender without a trigger falls back; explicit approvers may use home', async () => {
  const noTrigger = makeBridge({ im: makeIm({ trigger: null, chat: DIRECT_CHAT }) })
  assert.equal(await noTrigger.bridge.handleApproval(makeRequest(), async () => 'next-sentinel'), 'unavailable')
  assert.equal(noTrigger.calls.send.length, 0)
  noTrigger.bridge.dispose()

  const explicit = makeBridge({
    config: { approvers: ['u-9'] },
    im: makeIm({ trigger: null, chat: DIRECT_CHAT }),
  })
  const resultPromise = explicit.bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(explicit.calls.send[0].chat, DIRECT_CHAT.key)
  assert.match(JSON.stringify(explicit.calls.send[0].content), /审批人：指定用户/)
  assert.equal(await explicit.bridge.handleButton(makeButton({ user: 'u-9' })), true)
  assert.equal(await resultPromise, 'allowed-once')
  explicit.bridge.dispose()
})

test('any-admitted allows an otherwise non-trigger user', async () => {
  const { bridge } = makeBridge({ config: { approvers: 'any-admitted' } })
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(await bridge.handleButton(makeButton({ user: 'u-2' })), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('a subagent request resolves through the parent hosted record', async () => {
  const { bridge, calls } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest({ sessionId: 'sub-sid' }), async () => 'next-sentinel')
  await tick()
  assert.deepEqual(calls.of, ['sub-sid'])
  assert.deepEqual(calls.trigger, ['im-sid-1'])
  assert.equal(calls.send[0].chat, DIRECT_CHAT.key)
  assert.equal(await bridge.handleButton(makeButton({ token: `${tokenFor('sub-sid', 'call-1')}00000000` })), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('maxPending rejects new work while one card is pending', async () => {
  const { bridge, calls } = makeBridge({ config: { maxPending: 1 } })
  const first = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(await bridge.handleApproval(makeRequest(), async () => 'next-sentinel'), 'unavailable')
  assert.equal(calls.send.length, 1)
  bridge.dispose()
  assert.equal(await first, 'unavailable')
})

test('dispose resolves pending work unavailable and ignores later clicks', async () => {
  const { bridge } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  bridge.dispose()
  assert.equal(await resultPromise, 'unavailable')
  assert.equal(await bridge.handleButton(makeButton()), false)
})

test('tool arguments are included when callId is available', async () => {
  const messages = [{
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls","token":"secret"}' }],
  }]
  const { bridge, calls } = makeBridge()
  const resultPromise = bridge.handleApproval(makeRequest({ messages }), async () => 'next-sentinel')
  await tick()
  const card = JSON.stringify(calls.send[0].content)
  assert.match(card, /"type":"pre"/)
  assert.match(card, /"lang":"json"/)
  assert.match(card, /command/)
  assert.match(card, /\[redacted\]/)
  assert.doesNotMatch(card, /secret/)
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('a very long tool-argument card stays under the QQ-safe byte budget', async () => {
  const messages = [{
    role: 'assistant',
    content: [{
      type: 'tool-call',
      id: 'call-1',
      name: 'bash',
      arguments: JSON.stringify({ command: '参'.repeat(5000) }),
    }],
  }]
  const { bridge, calls } = makeBridge({
    im: makeIm({
      sendImpl: ({ content, call }) => {
        if (call === 1 && Buffer.byteLength(textOf(content), 'utf8') > CARD_TEXT_BUDGET_BYTES) {
          throw new Error('QQ length limit')
        }
        return { status: 'confirmed', message: { key: `qq:app|card-${call}` }, report: { dropped: [] } }
      },
    }),
  })
  const resultPromise = bridge.handleApproval(makeRequest({ messages }), async () => 'next-sentinel')
  await tick()
  assert.equal(calls.send.length, 1)
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('repeated callIds receive different tokens and operationIds', async () => {
  const { bridge, calls } = makeBridge()
  const first = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  const firstToken = parseButtonId(buttonIds(calls.send[0].content)[0].id).token
  assert.equal(await bridge.handleButton(makeButton({ token: firstToken })), true)
  assert.equal(await first, 'allowed-once')

  const second = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  const secondToken = parseButtonId(buttonIds(calls.send[2].content)[0].id).token
  assert.notEqual(secondToken, firstToken)
  assert.notEqual(calls.send[0].options.operationId, calls.send[2].options.operationId)
  assert.equal(await bridge.handleButton(makeButton({ token: secondToken, message: 'qq:app|card-3' })), true)
  assert.equal(await second, 'allowed-once')
  bridge.dispose()
})

test('uses the approval audit id for the token and operation id when available', async () => {
  const { bridge, calls } = makeBridge()
  bridge.noteSessionEvent(
    { id: 'sid-1' },
    {
      type: 'approval/asked',
      seq: 1,
      data: { id: 'audit-1', toolName: 'bash', callId: 'call-1', reason: 'sandbox escalation' },
    },
  )
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(calls.send[0].options.operationId, 'im-approval:audit-1')
  const expected = createHash('sha256').update('audit-1').digest('hex').slice(0, 16)
  const token = parseButtonId(buttonIds(calls.send[0].content)[0].id).token
  assert.equal(token, expected)
  assert.equal(await bridge.handleButton(makeButton({ token })), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('missing callId degrades the card but still permits approval', async () => {
  const { bridge, calls } = makeBridge({ random: (bytes) => 'a'.repeat(bytes * 2) })
  const resultPromise = bridge.handleApproval(makeRequest({ callId: null }), async () => 'next-sentinel')
  await tick()
  assert.match(JSON.stringify(calls.send[0].content), /参数：不可用/)
  assert.equal(await bridge.handleButton(makeButton({ token: 'a'.repeat(24) })), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('disabled arguments omit the section entirely', async () => {
  const { bridge, calls } = makeBridge({ config: { args: { enabled: false } } })
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  const card = JSON.stringify(calls.send[0].content)
  assert.doesNotMatch(card, /"type":"pre"/)
  assert.doesNotMatch(card, /参数：/)
  bridge.dispose()
  await resultPromise
})

test('group cards hide arguments unless showInGroups is enabled', async () => {
  const messages = [{
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"ls"}' }],
  }]
  const hidden = makeBridge({
    config: { allowGroups: true },
    im: makeIm({ record: GROUP_RECORD, trigger: GROUP_TRIGGER, chat: GROUP_CHAT }),
  })
  const hiddenResult = hidden.bridge.handleApproval(makeRequest({ messages }), async () => 'next-sentinel')
  await tick()
  assert.doesNotMatch(JSON.stringify(hidden.calls.send[0].content), /"type":"pre"/)
  hidden.bridge.dispose()
  await hiddenResult

  const shown = makeBridge({
    config: { allowGroups: true, args: { showInGroups: true } },
    im: makeIm({ record: GROUP_RECORD, trigger: GROUP_TRIGGER, chat: GROUP_CHAT }),
  })
  const shownResult = shown.bridge.handleApproval(makeRequest({ messages }), async () => 'next-sentinel')
  await tick()
  assert.match(JSON.stringify(shown.calls.send[0].content), /"type":"pre"/)
  shown.bridge.dispose()
  await shownResult
})

test('deriveMessages throwing still sends the card with unavailable arguments', async () => {
  const session = {
    id: 'sid-1',
    deriveMessages() {
      throw new Error('history unavailable')
    },
  }
  const { bridge, calls } = makeBridge()
  const resultPromise = bridge.handleApproval({
    agent: { session },
    toolName: 'bash',
    callId: 'call-1',
    reason: 'sandbox escalation',
  }, async () => 'next-sentinel')
  await tick()
  assert.match(JSON.stringify(calls.send[0].content), /参数：不可用/)
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})

test('quoteTrigger false omits the quote and statusMessage false suppresses the follow-up', async () => {
  const { bridge, calls } = makeBridge({ config: { quoteTrigger: false, statusMessage: false } })
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal('quote' in calls.send[0].options, false)
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  assert.equal(calls.send.length, 1)
  bridge.dispose()
})

test('a failing status message does not reject the approval or the click handler', async () => {
  const { bridge } = makeBridge({
    im: makeIm({
      sendImpl: ({ call }) => {
        if (call === 2) throw new Error('status send failed')
        return { status: 'confirmed', message: { key: 'qq:app|card-1' }, report: { dropped: [] } }
      },
    }),
  })
  const resultPromise = bridge.handleApproval(makeRequest(), async () => 'next-sentinel')
  await tick()
  assert.equal(await bridge.handleButton(makeButton()), true)
  assert.equal(await resultPromise, 'allowed-once')
  bridge.dispose()
})
