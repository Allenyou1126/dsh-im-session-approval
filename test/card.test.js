import test from 'node:test'
import assert from 'node:assert/strict'
import { CARD_TEXT_BUDGET_BYTES, buildCard, el } from '../lib/card.js'

const TOKEN = '0123456789abcdef'

function types(node) {
  const out = [node.type]
  for (const child of node.children) out.push(...types(child))
  return out
}

function textOf(node) {
  if (node.type === 'text') return node.attrs.content
  return node.children.map(textOf).join('')
}

function findType(node, type) {
  if (node.type === type) return node
  for (const child of node.children) {
    const found = findType(child, type)
    if (found) return found
  }
  return undefined
}

test('el converts strings and arrays into text/element children', () => {
  const tree = el('message',
    el('p', 'hello'),
    [el('p', { class: 'x' }, 'one'), el('p', 'two')])
  assert.equal(tree.type, 'message')
  assert.deepEqual(tree.attrs, {})
  assert.equal(tree.children.length, 3)
  assert.deepEqual(tree.children[0], {
    type: 'p',
    attrs: {},
    children: [{ type: 'text', attrs: { content: 'hello' }, children: [] }],
  })
  assert.equal(tree.children[1].attrs.class, 'x')
  assert.equal(textOf(tree.children[2]), 'two')
})

test('buildCard produces a message with a bold title, tool, reason, approver, args, and buttons', () => {
  const card = buildCard({
    title: '需要审批',
    labels: { allow: '允许一次', reject: '拒绝' },
    token: TOKEN,
    toolName: 'bash',
    reason: '需要提权执行',
    approver: '审批人：u-1',
    args: { available: true, text: '{"command":"ls"}', lang: 'json' },
  })

  assert.equal(card.type, 'message')
  assert.deepEqual(types(card).filter(type => type === 'title'), [])
  assert.equal(findType(card, 'b').children[0].attrs.content, '需要审批')
  assert.match(textOf(card), /工具：bash/)
  assert.match(textOf(card), /原因：需要提权执行/)
  assert.match(textOf(card), /审批人：u-1/)
  assert.match(textOf(card), /参数：/)

  const pre = findType(card, 'pre')
  assert.ok(pre)
  assert.equal(pre.attrs.lang, 'json')
  assert.equal(textOf(pre), '{"command":"ls"}')

  const buttons = findType(card, 'button-group').children
  assert.equal(buttons.length, 2)
  assert.equal(buttons[0].type, 'button')
  assert.equal(buttons[0].attrs.type, 'action')
  assert.equal(buttons[0].attrs.id, `apv_${TOKEN}_allow`)
  assert.equal(buttons[0].attrs.theme, 'success')
  assert.equal(textOf(buttons[0]), '允许一次')
  assert.equal(buttons[1].attrs.id, `apv_${TOKEN}_reject`)
  assert.equal(buttons[1].attrs.theme, 'danger')
  assert.equal(textOf(buttons[1]), '拒绝')
})

test('buildCard shows a degradation line when args are unavailable', () => {
  const card = buildCard({
    title: '需要审批',
    labels: { allow: '允许一次', reject: '拒绝' },
    token: TOKEN,
    toolName: 'bash',
    args: { available: false, reason: 'missing-call-id' },
  })
  assert.equal(findType(card, 'pre'), undefined)
  assert.match(textOf(card), /参数：不可用/)
})

test('buildCard omits the arguments section when args are disabled', () => {
  const card = buildCard({
    title: '需要审批',
    labels: { allow: '允许一次', reject: '拒绝' },
    token: TOKEN,
    toolName: 'bash',
  })
  assert.equal(findType(card, 'pre'), undefined)
  assert.doesNotMatch(textOf(card), /参数：/)
})

test('buildCard omits empty reason and approver lines', () => {
  const card = buildCard({
    title: '需要审批',
    labels: { allow: '允许一次', reject: '拒绝' },
    token: TOKEN,
    toolName: 'bash',
    reason: '',
    approver: '',
  })
  assert.doesNotMatch(textOf(card), /原因：/)
  assert.doesNotMatch(textOf(card), /审批人：/)
})

test('buildCard caps the whole body to the QQ-safe byte budget and marks truncation', () => {
  const card = buildCard({
    title: '需要审批',
    labels: { allow: '允许一次', reject: '拒绝' },
    token: TOKEN,
    toolName: 'bash',
    reason: '需要提权执行',
    args: { available: true, text: '参'.repeat(5000), lang: 'text' },
  })
  const body = textOf(card)
  assert.ok(Buffer.byteLength(body, 'utf8') <= CARD_TEXT_BUDGET_BYTES)
  assert.match(body, /truncated/)
  assert.equal(findType(card, 'button-group').children.length, 2)
})
