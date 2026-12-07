/**
 * Placeholder entry for the bundle scaffold.
 *
 * Task 5 replaces the body with the approval bridge wiring. Keeping the
 * parse/early-return shape here lets the manifest and patch be committed
 * before the bridge exists.
 */
import { parseConfig } from './lib/config.js'

export const name = 'im-session-approval'
export const inject = ['im']

export function apply(ctx, config) {
  const parsed = parseConfig(config)
  if (!parsed.enabled) {
    ctx.logger?.info('im-session-approval: disabled')
    return
  }
  ctx.logger?.info('im-session-approval: configured; bridge wiring is added in Task 5')
}
