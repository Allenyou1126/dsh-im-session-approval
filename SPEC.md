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
- `index.js`: exports `name`, `inject = ['im']`, `apply(ctx, config)`; parse config, disabled -> log + return, valid -> create bridge, register `approval/request` with `{ prepend: true }`, `im/button`, `session/event` (to capture `approval/asked`), and `ctx.effect` cleanup.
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
- `approvers: trigger-sender` requires a trigger message; `any-admitted` trusts the IM source allowlist; an explicit array is checked against `event.user.id`, with surrounding whitespace trimmed.
- `args.showInGroups: false` omits args from group cards even when `args.enabled`.
- `fallback: next` only applies before a card is sent, **except** a confirmed card whose buttons were dropped: the card cannot approve, so the request is delegated to the remaining answerers. A timeout while the card send is still in flight also delegates to the remaining answerers after the send settles. After a confirmed, usable card, failures resolve an outcome instead of calling `next()`.
- `args.redact` recursively replaces values whose key matches `token|secret|password|passwd|api[-_]?key|authorization|cookie` with `[redacted]`; best-effort, documented as not covering secrets inside command strings.

## Data flow

1. `approval/request` receives `req` (`agent`, `toolName`, optional `callId`, `reason`, `signal`).
2. `record = ctx.im.sessions.of(req.agent.session.id)`; undefined -> `next()`.
3. `trigger = ctx.im.sessions.trigger(record.sessionId)`; `chat = trigger?.chat.key ?? writable home binding`; no chat -> fallback.
4. Group chat and `allowGroups: false` -> fallback.
5. Resolve approver; unsafe/absent -> fallback. `trigger-sender` without a trigger -> fallback.
6. Aborted signal -> `cancelled`; `pending.size >= maxPending` -> fallback.
7. Token: capture the service-generated `ApprovalRequestId` from the `approval/asked` session event; use `sha256(auditId)`'s first 16 hex as the button token and the full audit id as the `operationId`. If the audit event was not captured, fall back to a 16-hex callId hash plus an 8-hex per-request nonce (max 3 retries). Button ids `apv_<token>_allow` / `apv_<token>_reject`.
8. Args: if enabled and (not group or `showInGroups`), call `req.agent.session.deriveMessages()`, find the **newest** assistant content block `type === 'tool-call' && id === req.callId`, read `arguments`; pretty-print valid JSON, truncate to `maxChars`, optionally redact. Missing callId/not found/throw -> show `参数不可用` and continue.
9. Build card: `message` -> bold title paragraph (not `<title>`; QQ markdown has no title registration), tool name, reason, approver hint, args `pre` (`lang: json` or `text`), `button-group` with two `button type=action`. The whole card body is capped at 3000 UTF-8 bytes; title/tool/reason/labels/args are truncated to fit.
10. Register pending before sending: token, chat, sessionId, approver, cardKey (filled after send), timer, abort listener.
11. `ctx.im.send(chat, card, { session: record.sessionId, quote: quoteTrigger && trigger ? trigger.key : undefined, operationId: 'im-approval:' + token, signal: req.signal })`.
12. `confirmed` and `report.dropped` contains no `button:*` / `interaction-dropped` -> wait. If buttons dropped: with `fallback: next`, delegate to the remaining answerers; otherwise return `unavailable` with a retry status. A timeout while `send` is in flight marks the entry for delegation; once `send` settles (confirmed or failed), call `next()` and, if a card exists, post “已转交 Web UI”. An abort while `send` is in flight is already cancelled by the approval signal; keep waiting for the send and, if a card appears late, post “审批已取消”. Other non-confirmed sends fall back only when no stored card message exists; a stored partial/uncertain card is post-send and resolves `unavailable`.
13. `im/button`: parse id, find pending, verify chat, message key, session (when present), and user; resolve allow -> `allowed-once`, reject -> `rejected`; remove pending; send best-effort status message. Invalid/duplicate/stale clicks are ignored.
14. Timeout -> `onTimeout`; abort -> `cancelled`; cleanup timer/listener, late clicks ignored, best-effort status message.
15. Dispose -> clear all pending, resolve `unavailable`, clear timers/listeners.

## Edge cases

| Case | Behavior |
|---|---|
| No IM service / non-IM session / `sessions.of` undefined | `next()` |
| No writable chat / group disallowed / no safe approver | `fallback` (default `unavailable`) |
| `trigger-sender` without trigger | `fallback`; explicit approvers + home binding may send |
| Send throws / `failed` / `uncertain` / `partial` without a stored card message | remove pending, `fallback` |
| `uncertain` / `partial` with a stored card message | remove pending, `unavailable` (no second prompt) |
| `confirmed` but buttons dropped | with `fallback: next` delegate after the card; otherwise `unavailable` and ask for a retry |
| Timeout while the card send is in flight | wait for the send; delegate to the remaining answerers (Web UI); post “已转交 Web UI” if a card exists |
| Abort while the card send is in flight | approval signal already cancels; late card gets “审批已取消” status |
| Approver ids with whitespace | trimmed before matching `event.user.id` |
| Already aborted before send | `cancelled` without sending |
| Abort while waiting | cleanup, `cancelled`; late click ignored |
| Timeout | `onTimeout`; cleanup; late click ignored |
| Wrong user/chat/message/session | ignore, keep pending |
| Duplicate/stale click | ignore |
| Token collision | nonce retry; still colliding -> `fallback` |
| No callId / args not found / `deriveMessages` throws | `参数不可用` text; approval continues |
| Invalid/long args | raw or truncated text; the whole card is capped at 3000 UTF-8 bytes; no approval failure |
| pending over `maxPending` | new request `fallback` |
| Plugin dispose | all pending resolve `unavailable` |
| Restart | pending lost; old clicks useless; documented |
| QQ passive window expired | send failure -> fallback; `quoteTrigger: false` can use active message |

## Tests

Automated with `node --test`, fake ctx/im/agent:

- config defaults, unknown fields, ranges, approvers, labels, args.
- ids: callId base deterministic, no callId random, button id parse, audit-id token (no randomness), per-request nonce fallback, collision retry, repeated callIds.
- args: found/missing/no callId/deriveMessages throws/long/invalid JSON/redact/pretty/latest duplicate id.
- card: bold title (no title element), tool/reason, args pre, two buttons, unavailable text, 3000-byte body cap.
- bridge: non-IM next; IM C2C send; allow/reject; wrong user/chat/message/session; duplicate; abort; timeout; slow-send timeout delegate; slow-send abort late status; send failure; failed-send platform error logging; dropped button with and without fallback next; long-card send; repeated callId operation ids; group off/on; no trigger; explicit approvers; subagent parent mapping; maxPending; status message; dispose.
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
- Long arguments cannot exceed the 3000-byte card body cap.
- The approval audit id is used for the token/operationId when captured; the callId+nonce fallback is only for a missed audit event.
- A timeout while the card send is in flight delegates to the Web UI; an aborted slow send leaves a cancellation status on the late card; approver ids are trimmed.
- Repeated/synthesized callIds get distinct tokens and operation ids; the newest tool-call args are shown.
- Dropped buttons with `fallback: next` delegate; the default fails closed with a retry status.
- Wrong-user/duplicate/abort/timeout/send-failure paths are safe.
- Subagent approvals map to the parent chat.
- The plugin writes no argument bodies to logs; args are bounded and best-effort redacted, not a security boundary.
- A failed send result includes its platform error in the diagnostic warn context.
- README, config docs, locale metadata, icon, `engines.dsh` complete.
- Optional QQ live verification completed or explicitly reported unverified.

## Assumptions / decisions

- The target profile mounts `dsh-im` and an adapter with Satori buttons.
- The workspace is a new standalone bundle; work in place. No worktree; initialize a local git repo for the ledger/commits.
- Card copy is Chinese by default; `title` and labels are configurable.
- Default group behavior is off; default fallback is fail-closed; default redaction is on.
- The plugin is a local bundle; no publish.
- `dsh-im` is experimental; pin `engines.dsh` to `^0.2.3-alpha.4`.

## Review rulings (post-review)

- Confirmed card with dropped buttons follows `fallback`: `next` delegates; `unavailable` fails closed with a retry status. The old status text claimed the Web UI was available when it had never been prompted.
- The approval token is the callId hash plus an 8-hex per-request nonce. DSH can synthesize duplicate call ids (`call-0`), and `dsh-im` receipts are keyed by `operationId`; reusing only `sessionId+callId` could replay an old card or conflict.
- The whole card body is capped at 3000 UTF-8 bytes. QQ sends markdown as one message and rejects over-length bodies; truncating only `args.maxChars` was not enough. The cap may truncate earlier than `args.maxChars`.
- A failed/uncertain/partial send with no stored card message is pre-send and uses `fallback`; one with a stored card message is post-send and resolves `unavailable`. This avoids a second prompt for a card that exists.
- The user asked to use the approval request's own id instead of random. The event does not expose it, so the bridge listens to `session/event` for `approval/asked`, hashes that service-generated `ApprovalRequestId` into the button token, and uses the full id as `operationId`. The callId+nonce path remains a defensive fallback when the audit event was missed.
- User follow-up: a slow-send timeout now delegates to the Web UI; an abort is already cancelled by the approval signal, so a late card gets a cancellation status instead of a Web UI prompt. Approver ids are trimmed before matching.
- Post-review minor: a failed send result now logs the platform `error` in the warn context; argument bodies remain absent from logs.

## Live finding — QQ text fallback (2026-12-07)

A QQ live test rendered the card body correctly but showed the action buttons as `[允许一次] [拒绝]`; the bridge then sent “审批按钮不可用”. Root cause: the QQ adapter's `keyboardEnabled = config.keyboard && config.markdown`. The live Nix patch put `config: { markdown: true, keyboard: true }` on the `im-connector-qq` plugin row, but that connector's `Config` is empty and its `apply(ctx)` ignores config; a bot's options are a per-bot record with defaults `markdown=false`, `keyboard=false`. The adapter therefore used text mode and dropped the action buttons (`interaction-dropped`), and the bridge correctly failed closed.

Fix: the Bots page does not expose platform options (known limitation: only the Feishu/Lark product is chosen at creation). Enable `markdown` and `keyboard` through `ctx.imConnector.update(id, { options: { ...bot.options, markdown: true, keyboard: true } })` from a host plugin, or edit the bot's `options` in the `im_connector` storage record while DSH is stopped and restart; confirm the QQ application has the markdown/keyboard permissions. Remove the ineffective `config` from the `im-connector-qq` row. Put the approval plugin's `onTimeout` under `config:`, not at the row top level. The status text now names `ctx.imConnector.update` (or the bot record), and the warn context records the actual `report.dropped`; the bridge behavior itself was correct.
