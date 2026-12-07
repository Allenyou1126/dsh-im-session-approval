/**
 * IM approval bridge: turns `approval/request` into an IM card with buttons.
 *
 * The bridge is deliberately platform-neutral: it only uses `ctx.im`'s public
 * shape (`sessions.of`, `sessions.trigger`, `chat`, `send`) and publishes a
 * plain Satori card. QQ maps the card to markdown + a custom keyboard; Lark
 * maps it to an interactive card.
 */
import { renderArgs } from './args.js'
import { buildCard, el } from './card.js'
import { claimToken, parseButtonId } from './ids.js'

const BUTTON_DROP_REASON = 'interaction-dropped'

/**
 * Whether a send report says at least one action button became text.
 * @param {{ dropped?: readonly { what?: string, reason?: string }[] }} [report] - render report.
 * @returns {boolean} true when a button cannot be clicked.
 */
function hasDroppedButton(report) {
  if (!report || !Array.isArray(report.dropped)) return false
  return report.dropped.some(entry =>
    entry?.reason === BUTTON_DROP_REASON || String(entry?.what ?? '').startsWith('button:'))
}

/**
 * One bridge instance for one profile composition.
 *
 * Pending requests live only in this object. `dispose()` resolves every
 * undecided request `unavailable`; restart recovery deliberately does not
 * re-create cards or promises.
 */
export class ApprovalBridge {
  #im
  #config
  #logger
  #random
  #setTimer
  #clearTimer
  #pending = new Map()
  #auditBySession = new Map()

  /**
   * @param {object} input - dependencies.
   * @param {object} input.im - `ctx.im` facade.
   * @param {object} input.config - parsed config from `lib/config.js`.
   * @param {{ warn?: (...args: unknown[]) => void } | undefined} [input.logger] - optional logger.
   * @param {(bytes: number) => string} [input.random] - injectable random hex source.
   * @param {typeof setTimeout} [input.setTimer] - injectable timer (tests).
   * @param {typeof clearTimeout} [input.clearTimer] - injectable clearer (tests).
   */
  constructor({ im, config, logger, random, setTimer = setTimeout, clearTimer = clearTimeout }) {
    if (!im || !im.sessions
      || typeof im.sessions.of !== 'function'
      || typeof im.sessions.trigger !== 'function'
      || typeof im.send !== 'function') {
      throw new TypeError('ApprovalBridge requires an im facade with sessions.of, sessions.trigger, and send')
    }
    this.#im = im
    this.#config = config
    this.#logger = logger
    this.#random = random
    this.#setTimer = setTimer
    this.#clearTimer = clearTimer
  }

  /** Number of requests waiting for a click, timeout, or abort. */
  get pendingCount() {
    return this.#pending.size
  }

  /**
   * Answer one approval request.
   *
   * @param {object} req - `ApprovalRequestEvent` plus the live agent.
   * @param {() => Promise<unknown>} next - the rest of the approval waterfall.
   * @returns {Promise<'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' | unknown>} outcome.
   */
  async handleApproval(req, next) {
    try {
      return await this.#approve(req, next)
    } catch (error) {
      this.#warn('approval failed unexpectedly', error)
      return 'unavailable'
    }
  }

  /**
   * Consume one button click. Unknown, unauthorized, stale, and duplicate
   * clicks return false without touching the pending request.
   *
   * @param {object} event - `im/button` event.
   * @returns {Promise<boolean>} true when this click decided a request.
   */
  async handleButton(event) {
    try {
      const parsed = parseButtonId(event?.id)
      if (parsed === undefined) return false
      const entry = this.#pending.get(parsed.token)
      if (entry === undefined) return false
      if (!this.#matches(entry, event)) {
        this.#warn('ignored a click that did not match its pending approval', { token: parsed.token })
        return false
      }
      const outcome = parsed.decision === 'allow' ? 'allowed-once' : 'rejected'
      await this.#finish(entry, outcome, { event })
      return true
    } catch (error) {
      this.#warn('button handling failed unexpectedly', error)
      return false
    }
  }

  /**
   * Capture the service-generated `ApprovalRequestId` from the session audit
   * feed. The `approval/request` event itself does not expose it, but the
   * service appends `approval/asked` immediately before dispatch, so this is
   * the request's own id — no random token is needed when it is available.
   *
   * @param {{ id?: string, header?: { id?: string } }} session - the session whose log grew.
   * @param {{ type?: string, data?: { id?: string, toolName?: string, callId?: string, reason?: string } }} event - session event.
   * @returns {void}
   */
  noteSessionEvent(session, event) {
    if (event?.type !== 'approval/asked') return
    const sessionId = typeof session?.id === 'string' ? session.id : session?.header?.id
    const data = event.data
    if (typeof sessionId !== 'string' || sessionId.length === 0) return
    if (typeof data?.id !== 'string' || data.id.length === 0) return
    const queue = this.#auditBySession.get(sessionId) ?? []
    queue.push({
      id: data.id,
      toolName: data.toolName,
      callId: data.callId,
      reason: data.reason,
    })
    if (queue.length > 8) queue.shift()
    this.#auditBySession.set(sessionId, queue)
  }

  /** Resolve every undecided request unavailable and release timers/listeners. */
  dispose() {
    for (const entry of [...this.#pending.values()]) {
      entry.disposed = true
      this.#settleOnly(entry, 'unavailable')
    }
    this.#pending.clear()
    this.#auditBySession.clear()
  }

  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Core approval path.
   * @param {object} req - approval request.
   * @param {() => Promise<unknown>} next - remaining waterfall.
   * @returns {Promise<unknown>} outcome.
   */
  async #approve(req, next) {
    if (!this.#config.enabled) return this.#delegate(next)
    if (req.signal?.aborted) return 'cancelled'

    let record
    try {
      record = this.#im.sessions.of(req.agent?.session?.id)
    } catch (error) {
      this.#warn('session lookup failed', error)
      return this.#preSendFallback(next)
    }
    if (!record) return this.#delegate(next)

    const trigger = this.#triggerOf(record.sessionId)
    const bindings = Array.isArray(record.bindings) ? record.bindings : []
    const home = bindings.find(binding => binding.home === true && binding.writable === true)
    const chat = trigger?.chat?.key ?? home?.chat
    if (typeof chat !== 'string' || chat.length === 0) return this.#preSendFallback(next)
    if (!bindings.some(binding => binding.chat === chat && binding.writable === true)) {
      return this.#preSendFallback(next)
    }

    const chatInfo = trigger?.chat ?? this.#chatOf(chat)
    if (!chatInfo) return this.#preSendFallback(next)
    const chatType = chatInfo.ref?.type
    if (!this.#config.allowGroups && chatType !== 'direct') return this.#preSendFallback(next)
    const isGroup = chatType === 'group'

    const approver = this.#approver(trigger)
    if (approver === undefined) return this.#preSendFallback(next)
    if (req.signal?.aborted) return 'cancelled'
    if (this.#pending.size >= this.#config.maxPending) {
      this.#warn('approval queue is full', { pending: this.#pending.size })
      return this.#preSendFallback(next)
    }

    const auditId = this.#takeAuditId(req.agent.session.id, req)
    let token
    try {
      token = claimToken({
        sessionId: req.agent.session.id,
        callId: req.callId,
        auditId,
        isTaken: candidate => this.#pending.has(candidate),
        random: this.#random,
      })
    } catch (error) {
      this.#warn('approval token allocation failed', error)
      return this.#preSendFallback(next)
    }

    const args = this.#argsFor(req, isGroup)
    const card = buildCard({
      title: this.#config.title,
      labels: this.#config.labels,
      token,
      toolName: req.toolName,
      reason: req.reason,
      approver: approver.hint,
      args,
    })

    const { promise, resolve } = Promise.withResolvers()
    const entry = {
      token,
      chat,
      sessionId: record.sessionId,
      allowed: approver.allowed,
      cardKey: undefined,
      cardSent: false,
      settled: false,
      sending: false,
      delegate: false,
      delegateReason: undefined,
      settleReason: undefined,
      statusAttempted: false,
      disposed: false,
      resolve,
      timer: undefined,
      abortListener: undefined,
      signal: req.signal,
    }
    this.#pending.set(token, entry)
    entry.timer = this.#setTimer(() => {
      void this.#finish(entry, this.#config.onTimeout, { reason: 'timeout' })
    }, this.#config.timeoutMs)
    entry.timer?.unref?.()

    if (req.signal !== undefined) {
      const onAbort = () => { void this.#finish(entry, 'cancelled', { reason: 'abort' }) }
      req.signal.addEventListener('abort', onAbort, { once: true })
      entry.abortListener = onAbort
      if (req.signal.aborted) {
        void this.#finish(entry, 'cancelled', { reason: 'abort' })
        return promise
      }
    }

    let sent
    entry.sending = true
    try {
      sent = await this.#im.send(chat, card, {
        session: entry.sessionId,
        ...(this.#config.quoteTrigger && trigger?.key ? { quote: trigger.key } : {}),
        operationId: auditId === undefined ? `im-approval:${token}` : `im-approval:${auditId}`,
        signal: req.signal,
      })
    } catch (error) {
      entry.sending = false
      this.#warn('approval card send failed', error)
      if (entry.delegate) {
        this.#pending.delete(entry.token)
        return req.signal?.aborted ? 'cancelled' : this.#delegate(next)
      }
      await this.#finish(entry, 'unavailable', { reason: 'send', status: false })
      return this.#preSendFallback(next)
    }
    entry.sending = false

    if (entry.delegate) {
      if (sent?.message) {
        entry.cardSent = true
        entry.cardKey = sent.message.key
        if (this.#config.statusMessage && !entry.statusAttempted) {
          entry.statusAttempted = true
          await this.#sendStatus(entry, 'unavailable', { reason: 'delegated' })
        }
      }
      this.#pending.delete(entry.token)
      return req.signal?.aborted ? 'cancelled' : this.#delegate(next)
    }

    const confirmed = sent?.status === 'confirmed'
    const dropped = hasDroppedButton(sent?.report)
    if (!confirmed || dropped) {
      const cardSent = Boolean(sent?.message)
      entry.cardSent = cardSent
      entry.cardKey = sent?.message?.key
      this.#warn('approval card was not usable', {
        status: sent?.status,
        dropped: sent?.report?.dropped ?? [],
        error: sent?.error,
      })
      if (dropped && this.#config.fallback === 'next') {
        // The card exists but cannot approve anything. Delegate to the
        // remaining answerers so the request is still actionable.
        await this.#finish(entry, 'unavailable', {
          reason: 'buttons-dropped-delegated',
          status: cardSent,
        })
        return this.#delegate(next)
      }
      await this.#finish(entry, 'unavailable', {
        reason: dropped ? 'buttons-dropped' : 'send-status',
        status: cardSent,
      })
      return cardSent ? 'unavailable' : this.#preSendFallback(next)
    }

    entry.cardSent = true
    entry.cardKey = sent?.message?.key
    if (entry.settled) {
      if (this.#config.statusMessage && !entry.statusAttempted && !entry.disposed) {
        entry.statusAttempted = true
        await this.#sendStatus(entry, entry.outcome, { reason: entry.settleReason })
      }
      return await promise
    }
    return await promise
  }

  /**
   * Resolve the chat's trigger message.
   * @param {string} sessionId - hosted session id.
   * @returns {object | undefined} trigger message.
   */
  #triggerOf(sessionId) {
    try {
      return this.#im.sessions.trigger(sessionId) ?? undefined
    } catch (error) {
      this.#warn('trigger lookup failed', error)
      return undefined
    }
  }

  /**
   * Resolve a chat record for a session without a trigger message.
   * @param {string} chat - chat key.
   * @returns {object | undefined} chat record.
   */
  #chatOf(chat) {
    try {
      return typeof this.#im.chat === 'function' ? this.#im.chat(chat) ?? undefined : undefined
    } catch (error) {
      this.#warn('chat lookup failed', error)
      return undefined
    }
  }

  /**
   * Resolve the allowed-user set and the card's approver hint.
   * @param {{ sender?: { id?: string, name?: string } } | undefined} trigger - trigger message.
   * @returns {{ allowed: Set<string> | null, hint: string } | undefined} approver, or undefined when unsafe.
   */
  #approver(trigger) {
    const mode = this.#config.approvers
    if (Array.isArray(mode)) {
      return { allowed: new Set(mode), hint: '审批人：指定用户' }
    }
    if (mode === 'any-admitted') {
      return { allowed: null, hint: '审批人：任何被允许的成员' }
    }
    const sender = trigger?.sender
    if (typeof sender?.id !== 'string' || sender.id.length === 0) return undefined
    return {
      allowed: new Set([sender.id]),
      hint: `审批人：${sender.name || sender.id}`,
    }
  }

  /**
   * Read and render argument previews when the policy allows showing them.
   * @param {object} req - approval request.
   * @param {boolean} isGroup - whether the target chat is a group.
   * @returns {object | undefined} rendered args, or undefined when hidden.
   */
  #argsFor(req, isGroup) {
    if (!this.#config.args.enabled) return undefined
    if (isGroup && !this.#config.args.showInGroups) return undefined
    try {
      return renderArgs(req.agent?.session, req.callId, {
        maxChars: this.#config.args.maxChars,
        redact: this.#config.args.redact,
      })
    } catch (error) {
      this.#warn('argument preview failed', error)
      return { available: false, reason: 'not-found' }
    }
  }

  /**
   * Take the newest unconsumed audit id matching this request's identity.
   * @param {string} sessionId - requesting agent session id.
   * @param {object} req - approval request.
   * @returns {string | undefined} the service-generated approval id.
   */
  #takeAuditId(sessionId, req) {
    const queue = this.#auditBySession.get(sessionId)
    if (!queue || queue.length === 0) return undefined
    for (let index = queue.length - 1; index >= 0; index--) {
      const entry = queue[index]
      if (entry.toolName !== req.toolName) continue
      if ((entry.callId ?? undefined) !== (req.callId ?? undefined)) continue
      if ((entry.reason ?? undefined) !== (req.reason ?? undefined)) continue
      queue.splice(index, 1)
      if (queue.length === 0) this.#auditBySession.delete(sessionId)
      return entry.id
    }
    return undefined
  }

  /**
   * Whether a click identifies the pending card, chat, session, and allowed user.
   * @param {object} entry - pending request.
   * @param {object} event - `im/button` event.
   * @returns {boolean} true when the click may decide this request.
   */
  #matches(entry, event) {
    if (event?.chat?.key !== entry.chat) return false
    if (event?.message?.key !== undefined && entry.cardKey !== undefined
      && event.message.key !== entry.cardKey) return false
    if (event?.session !== undefined && event.session !== entry.sessionId) return false
    const userId = event?.user?.id
    if (typeof userId !== 'string' || userId.length === 0) return false
    return entry.allowed === null || entry.allowed.has(userId)
  }

  /**
   * Remove one pending entry and resolve its promise.
   * @param {object} entry - pending request.
   * @param {string} outcome - approval outcome.
   * @returns {boolean} true when this call settled the request.
   */
  #settleOnly(entry, outcome) {
    if (entry.settled) return false
    entry.settled = true
    entry.outcome = outcome
    if (entry.timer !== undefined) {
      this.#clearTimer(entry.timer)
      entry.timer = undefined
    }
    if (entry.abortListener !== undefined && entry.signal !== undefined) {
      entry.signal.removeEventListener('abort', entry.abortListener)
      entry.abortListener = undefined
    }
    this.#pending.delete(entry.token)
    entry.resolve(outcome)
    return true
  }

  /**
   * Settle and, when a card was published, send a best-effort status message.
   * @param {object} entry - pending request.
   * @param {string} outcome - approval outcome.
   * @param {{ reason?: string, status?: boolean, event?: object }} [options] - status and click context.
   * @returns {Promise<void>} resolves after the optional status send.
   */
  async #finish(entry, outcome, options = {}) {
    if (entry.sending && options.reason === 'timeout') {
      // The card send is still in flight. Do not publish a dead card or settle
      // with a timeout: hand the request to the remaining answerers (Web UI)
      // once the send settles.
      entry.delegate = true
      entry.delegateReason = 'timeout'
      if (entry.timer !== undefined) {
        this.#clearTimer(entry.timer)
        entry.timer = undefined
      }
      if (entry.abortListener !== undefined && entry.signal !== undefined) {
        entry.signal.removeEventListener('abort', entry.abortListener)
        entry.abortListener = undefined
      }
      return
    }
    if (!this.#settleOnly(entry, outcome)) return
    entry.settleReason = options.reason
    if (options.status !== false && entry.cardSent && this.#config.statusMessage && !entry.statusAttempted) {
      entry.statusAttempted = true
      await this.#sendStatus(entry, outcome, options)
    }
  }

  /**
   * Publish a best-effort chat status line for a settled card.
   * @param {object} entry - settled request.
   * @param {string} outcome - approval outcome.
   * @param {{ reason?: string, event?: object }} options - reason and click context.
   * @returns {Promise<void>} resolves even when the platform rejects the send.
   */
  async #sendStatus(entry, outcome, options) {
    const quote = options.event?.message?.key ?? entry.cardKey
    const referrer = options.event?.raw?.referrer
    try {
      await this.#im.send(entry.chat, el('message', el('p', this.#statusText(outcome, options.reason))), {
        session: entry.sessionId,
        ...(quote === undefined ? {} : { quote }),
        ...(referrer === undefined ? {} : { referrer }),
        operationId: `im-approval-status:${entry.token}`,
      })
    } catch (error) {
      this.#warn('approval status send failed', error)
    }
  }

  /**
   * Human-readable status line.
   * @param {string} outcome - approval outcome.
   * @param {string | undefined} reason - timeout/abort/drop reason.
   * @returns {string} short copy.
   */
  #statusText(outcome, reason) {
    if (reason === 'timeout') return '审批已超时'
    if (reason === 'abort') return '审批已取消'
    if (reason === 'delegated') return '审批已转交 Web UI'
    if (reason === 'buttons-dropped-delegated') return '审批按钮不可用，已转交 Web UI'
    if (reason === 'buttons-dropped') {
      return '审批按钮不可用：当前 IM bot 未启用可交互按钮（QQ 请用 ctx.imConnector.update 或 bot record 开启 markdown + keyboard；Bots 页暂无该选项），请重新发起'
    }
    if (outcome === 'allowed-once') return '已允许一次'
    if (outcome === 'rejected') return '已拒绝'
    return '审批不可用'
  }

  /**
   * Call the rest of the waterfall if it exists.
   * @param {(() => Promise<unknown>) | undefined} next - continuation.
   * @returns {unknown} delegated result.
   */
  #delegate(next) {
    return typeof next === 'function' ? next() : 'unavailable'
  }

  /**
   * Failure path used before a card is confirmed published.
   * @param {() => Promise<unknown>} next - remaining waterfall.
   * @returns {unknown} configured fallback.
   */
  #preSendFallback(next) {
    return this.#config.fallback === 'next' ? this.#delegate(next) : 'unavailable'
  }

  /**
   * Log without making logging failures affect the approval.
   * @param {string} message - diagnostic text.
   * @param {unknown} [detail] - optional error/context.
   * @returns {void}
   */
  #warn(message, detail) {
    try {
      this.#logger?.warn?.(`im-session-approval: ${message}`, detail)
    } catch {
      // A broken logger must not turn a closed approval into an exception.
    }
  }
}
