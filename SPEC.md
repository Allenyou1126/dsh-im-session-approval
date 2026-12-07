# dsh-im-session-approval — Implementation Spec

Status: approved 2026-12-07 via plan mode.
Baseline: DSH `0.2.3-alpha.4`, `@deepseek-ai/dsh-im` `0.2.3-alpha.4`, QQ adapter `4.0.1-alpha.3`, Lark adapter `4.0.1-alpha.3`.

## Goal

Implement a DSH Host bundle that:

- listens to the `approval/request` waterfall (`@deepseek-ai/dsh-user-approval`);
- detects whether the requesting agent session is IM-hosted via `ctx.im.sessions.of(agent.session.id)`;
- sends a Satori approval card to the corresponding IM chat, with `允许一次` / `拒绝` buttons;
- receives the click through `im/button`, verifies chat/message/session/user, and returns `allowed-once` / `rejected`;
- shows a bounded tool-argument preview when `callId` is available, using `req.agent.session.deriveMessages()` to find the `tool-call` block and `arguments`, rendered as `pre` (QQ markdown fenced code block);
- fails closed on timeout/error and delegates non-IM sessions with `next()`.

## Non-goals

- No DSH core or `ApprovalRequestEvent` changes.
- No Web UI changes.
- No platform-specific card edit/delete; QQ has no message edit.
- No durable pending approvals across restarts.
- No npm publish or Cloud publication.
- No group approval management UI.

## Package

Name `dsh-im-session-approval`, row id `im-session-approval`, private local bundle.

```text
package.json
cordis.patch.yml
index.js
lib/config.js
lib/ids.js
lib/args.js
lib/card.js
lib/bridge.js
test/config.test.js
test/ids.test.js
test/args.test.js
test/card.test.js
test/bridge.test.js
test/index.test.js
locale/en.json
locale/zh.json
icon.svg
README.md
README.zh.md
LICENSE
```

- `package.json`: `type: module`, `main: index.js`, `exports` for `.`, `./locale/*.json`, `./icon`, `./package.json`; `files` includes runtime + locale + icon + docs; `engines.node >=24.22.3`, `engines.dsh ^0.2.3-alpha.4`; `dsh.bundle.patch: ./cordis.patch.yml`; no runtime dependencies.
- `cordis.patch.yml`: insert row `id: im-session-approval`, `name: 'dsh-im-session-approval'`, `inject: [im]`, `config: {}`.
- `index.js`: exports `name`, `inject = ['im']`, `apply(ctx, config)`; parse config, disabled -> log + return, valid -> create bridge, register `approval/request` with `{ prepend: true }`, `im/button`, and `ctx.effect` cleanup.
- Card elements are plain `{ type, attrs, children }` Satori shapes; a local `el()` helper turns string children into `text` elements. No `cordis-plugin-im-core` import is required.

## Config (public schema)

```yaml
config:
  enabled: true
  timeoutMs: 300000
  onTimeout: unavailable      # unavailable | cancelled | rejected
  allowGroups: false
  approvers: trigger-sender   # trigger-sender | any-admitted | ["<platform user id>", ...]
  fallback: unavailable       # unavailable | next
  quoteTrigger: true
  statusMessage: true
  maxPending: 8
  title: 需要审批
  labels:
    allow: 允许一次
    reject: 拒绝
  args:
    enabled: true
    maxChars: 4096
    redact: true
    showInGroups: false
```

- Unknown fields, wrong types, and out-of-range values throw an activation error naming the YAML path.
- `approvers: trigger-sender` requires a trigger message; `any-admitted` trusts the IM source allowlist; an explicit array is checked against `event.user.id`.
- `args.showInGroups: false` omits args from group cards even when `args.enabled`.
- `fallback: next` only applies before a card is sent; after a confirmed card, failures resolve an outcome instead of calling `next()`.
- `args.redact` recursively replaces values whose key matches `token|secret|password|passwd|api[-_]?key|authorization|cookie` with `[redacted]`; best-effort, documented as not covering secrets inside command strings.

## Data flow

1. `approval/request` receives `req` (`agent`, `toolName`, optional `callId`, `reason`, `signal`).
2. `record = ctx.im.sessions.of(req.agent.session.id)`; undefined -> `next()`.
3. `trigger = ctx.im.sessions.trigger(record.sessionId)`; `chat = trigger?.chat.key ?? writable home binding`; no chat -> fallback.
4. Group chat and `allowGroups: false` -> fallback.
5. Resolve approver; unsafe/absent -> fallback. `trigger-sender` without a trigger -> fallback.
6. Aborted signal -> `cancelled`; `pending.size >= maxPending` -> fallback.
7. Token: `callId` -> `sha256(sessionId + "\0" + callId)` first 16 hex; else random 16 hex. On collision append a short nonce (max 3), else fallback. Button ids `apv_<token>_allow` / `apv_<token>_reject`.
8. Args: if enabled and (not group or `showInGroups`), call `req.agent.session.deriveMessages()`, find assistant content block `type === 'tool-call' && id === req.callId`, read `arguments`; pretty-print valid JSON, truncate to `maxChars`, optionally redact. Missing callId/not found/throw -> show `参数不可用` and continue.
9. Build card: `message` -> bold title paragraph (not `<title>`; QQ markdown has no title registration), tool name, reason, approver hint, args `pre` (`lang: json` or `text`), `button-group` with two `button type=action`.
10. Register pending before sending: token, chat, sessionId, approver, cardKey (filled after send), timer, abort listener.
11. `ctx.im.send(chat, card, { session: record.sessionId, quote: quoteTrigger && trigger ? trigger.key : undefined, operationId: 'im-approval:' + token, signal: req.signal })`.
12. `confirmed` and `report.dropped` contains no `button:*` / `interaction-dropped` -> wait. Otherwise remove pending and fallback.
13. `im/button`: parse id, find pending, verify chat, message key, session (when present), and user; resolve allow -> `allowed-once`, reject -> `rejected`; remove pending; send best-effort status message. Invalid/duplicate/stale clicks are ignored.
14. Timeout -> `onTimeout`; abort -> `cancelled`; cleanup timer/listener, late clicks ignored, best-effort status message.
15. Dispose -> clear all pending, resolve `unavailable`, clear timers/listeners.

## Edge cases

| Case | Behavior |
|---|---|
| No IM service / non-IM session / `sessions.of` undefined | `next()` |
| No writable chat / group disallowed / no safe approver | `fallback` (default `unavailable`) |
| `trigger-sender` without trigger | `fallback`; explicit approvers + home binding may send |
| Send throws / `failed` / `uncertain` / `partial` | remove pending, `fallback` |
| `confirmed` but buttons dropped | remove pending, `fallback` |
| Already aborted before send | `cancelled` without sending |
| Abort while waiting | cleanup, `cancelled`; late click ignored |
| Timeout | `onTimeout`; cleanup; late click ignored |
| Wrong user/chat/message/session | ignore, keep pending |
| Duplicate/stale click | ignore |
| Token collision | nonce retry; still colliding -> `fallback` |
| No callId / args not found / `deriveMessages` throws | `参数不可用` text; approval continues |
| Invalid/long args | raw or truncated text; no approval failure |
| pending over `maxPending` | new request `fallback` |
| Plugin dispose | all pending resolve `unavailable` |
| Restart | pending lost; old clicks useless; documented |
| QQ passive window expired | send failure -> fallback; `quoteTrigger: false` can use active message |

## Tests

Automated with `node --test`, fake ctx/im/agent:

- config defaults, unknown fields, ranges, approvers, labels, args.
- ids: callId hash deterministic, no callId random, button id parse, collision retry.
- args: found/missing/no callId/deriveMessages throws/long/invalid JSON/redact/pretty.
- card: bold title (no title element), tool/reason, args pre, two buttons, unavailable text.
- bridge: non-IM next; IM C2C send; allow/reject; wrong user/chat/message/session; duplicate; abort; timeout; send failure; dropped button; group off/on; no trigger; explicit approvers; subagent parent mapping; maxPending; status message; dispose.
- index: disabled no listeners; valid registers prepend approval + button + effect; invalid config throws.

`npm test` and `npm run check` must pass. No unhandled rejection / hanging timer.

Live verification (requires a QQ sandbox bot with markdown + keyboard permissions), on a disposable profile, not `allenyou-web`:

1. Install `@deepseek-ai/dsh-im-bundle@0.2.3-alpha.4` and `@deepseek-ai/dsh-im-connector-qq@0.2.3-alpha.4`; bind a QQ bot; set `markdown: true`, `keyboard: true`.
2. Trigger a sandbox approval; verify C2C card with tool, reason, args code block, buttons.
3. Allow -> tool proceeds; `approval/asked` + `approval/decided` outcome `allowed-once`.
4. Reject -> `rejected`.
5. Second QQ account click -> ignored.
6. Short timeout/abort -> configured outcome; late clicks ignored.
7. Group off -> fallback; group on + explicit approvers -> only listed users.
8. Args code block renders; long args truncate.
9. Plugin manager title/description/icon/README render.

If no sandbox bot: report live E2E as unverified; do not claim it passed.

## Acceptance

- Automated tests and `npm run check` pass.
- Non-IM behavior unchanged.
- IM C2C card + allow/reject works in tests.
- Args shown when `callId` exists; degraded text otherwise; bounded/redacted.
- Wrong-user/duplicate/abort/timeout/send-failure paths are safe.
- Subagent approvals map to the parent chat.
- No secrets in logs or plain-text card body.
- README, config docs, locale metadata, icon, `engines.dsh` complete.
- Optional QQ live verification completed or explicitly reported unverified.

## Assumptions / decisions

- The target profile mounts `dsh-im` and an adapter with Satori buttons.
- The workspace is a new standalone bundle; work in place. No worktree; initialize a local git repo for the ledger/commits.
- Card copy is Chinese by default; `title` and labels are configurable.
- Default group behavior is off; default fallback is fail-closed; default redaction is on.
- The plugin is a local bundle; no publish.
- `dsh-im` is experimental; pin `engines.dsh` to `^0.2.3-alpha.4`.
