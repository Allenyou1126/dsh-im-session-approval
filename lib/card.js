/**
 * Satori card construction for one approval request.
 *
 * The card is a plain `{ type, attrs, children }` tree; `dsh-im`'s send funnel
 * normalizes it before a platform adapter renders it. Keeping the tree plain
 * avoids a runtime dependency on `@deepseek-ai/cordis-plugin-im-core`.
 *
 * The title is a bold paragraph rather than a `<title>` envelope: the QQ
 * markdown mode does not register a `title` element, so a `<title>` would be
 * dropped or fall back inconsistently there.
 */
import { buttonId } from './ids.js'

/**
 * Whether a value is already a Satori-shaped element.
 * @param {unknown} value - candidate.
 * @returns {boolean} true for `{ type, attrs, children }`.
 */
function isElementLike(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const element = /** @type {{ type?: unknown, attrs?: unknown, children?: unknown }} */ (value)
  return typeof element.type === 'string'
    && element.attrs !== null && typeof element.attrs === 'object'
    && Array.isArray(element.children)
}

/**
 * Whether a positional argument is a child rather than an attribute object.
 * @param {unknown} value - candidate.
 * @returns {boolean} true when `el(tag, value, ...)` should treat it as a child.
 */
function isChild(value) {
  return value === undefined || value === null || typeof value === 'boolean'
    || typeof value === 'string' || typeof value === 'number'
    || Array.isArray(value) || isElementLike(value)
}

/**
 * Append one normalized child to an output array.
 * @param {unknown} child - string, number, element, or nested array.
 * @param {object[]} out - destination.
 * @returns {void}
 */
function pushChild(child, out) {
  if (child === undefined || child === null || typeof child === 'boolean') return
  if (typeof child === 'string' || typeof child === 'number') {
    out.push({ type: 'text', attrs: { content: String(child) }, children: [] })
    return
  }
  if (Array.isArray(child)) {
    for (const entry of child) pushChild(entry, out)
    return
  }
  if (isElementLike(child)) {
    out.push(child)
    return
  }
  throw new TypeError(`invalid card child: ${Object.prototype.toString.call(child)}`)
}

/**
 * Build one plain Satori element.
 * @param {string} type - element tag.
 * @param {Record<string, unknown> | unknown} [attrs] - attributes, or the first child.
 * @param {...unknown} children - strings, numbers, elements, or arrays.
 * @returns {{ type: string, attrs: Record<string, unknown>, children: object[] }} element.
 */
export function el(type, attrs, ...children) {
  if (isChild(attrs)) {
    children.unshift(attrs)
    attrs = {}
  }
  const normalized = []
  for (const child of children) pushChild(child, normalized)
  return { type, attrs: attrs ?? {}, children: normalized }
}

/**
 * Build the approval card for one request.
 *
 * `args === undefined` means argument display is disabled and the card omits
 * that section entirely. An unavailable `args` result adds one explicit
 * degradation line, so the user knows the absence is intentional rather than
 * an empty command.
 *
 * @param {object} input - card input.
 * @param {string} [input.title] - card title.
 * @param {{ allow: string, reject: string }} [input.labels] - button labels.
 * @param {string} input.token - correlation token from `claimToken`.
 * @param {string} input.toolName - tool being approved.
 * @param {string} [input.reason] - asker's reason.
 * @param {string} [input.approver] - approver hint text.
 * @param {{ available: boolean, text?: string, lang?: string } | undefined} [input.args] - rendered args, or undefined when disabled.
 * @returns {{ type: string, attrs: Record<string, unknown>, children: object[] }} the card message element.
 */
export function buildCard({
  title = '需要审批',
  labels = { allow: '允许一次', reject: '拒绝' },
  token,
  toolName,
  reason,
  approver,
  args,
}) {
  const sections = [
    el('p', el('b', title)),
    el('p', `工具：${toolName ?? ''}`),
  ]
  if (reason) sections.push(el('p', `原因：${reason}`))
  if (approver) sections.push(el('p', approver))
  if (args !== undefined) {
    if (args.available) {
      sections.push(el('p', '参数：'))
      sections.push(el('pre', { lang: args.lang === 'json' ? 'json' : 'text' }, args.text ?? ''))
    } else {
      sections.push(el('p', '参数：不可用（缺 callId 或历史中找不到）'))
    }
  }
  sections.push(el('button-group',
    el('button', { type: 'action', id: buttonId(token, 'allow'), theme: 'success' }, labels.allow),
    el('button', { type: 'action', id: buttonId(token, 'reject'), theme: 'danger' }, labels.reject)))
  return el('message', ...sections)
}
