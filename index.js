/**
 * Host bundle entry for the IM approval bridge.
 *
 * The `inject` export keeps the row dormant until the profile mounts the IM
 * host. Mounting is the operator's opt-in; an empty config uses the defaults
 * (C2C only, trigger sender approval, fail closed).
 */
import { ApprovalBridge } from './lib/bridge.js'
import { parseConfig } from './lib/config.js'

export const name = 'im-session-approval'
export const inject = ['im']

/**
 * Validate the row config and install the bridge listeners.
 * @param {object} ctx - Cordis context with `im`.
 * @param {unknown} rawConfig - the profile patch row's config.
 * @returns {void}
 */
export function apply(ctx, rawConfig) {
  const config = parseConfig(rawConfig)
  if (!config.enabled) {
    ctx.logger?.info('im-session-approval: disabled')
    return
  }

  const bridge = new ApprovalBridge({
    im: ctx.im,
    config,
    logger: ctx.logger,
  })

  ctx.on('approval/request', (req, next) => bridge.handleApproval(req, next), { prepend: true })
  ctx.on('im/button', (event) => {
    void bridge.handleButton(event).catch((error) => {
      ctx.logger?.warn?.('im-session-approval: button handler failed', error)
    })
  })
  ctx.on('session/event', (session, event) => bridge.noteSessionEvent(session, event))
  ctx.effect(() => () => bridge.dispose(), 'im-session-approval: pending approvals')
  ctx.logger?.info('im-session-approval: active')
}
