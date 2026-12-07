# dsh-im-session-approval

Routes DeepSeek Harness `approval/request` events from IM-hosted sessions to the matching IM chat as a card with **Allow once** / **Reject** buttons, with an optional bounded tool-argument preview.

## What it does

- Listens to the `approval/request` waterfall of `@deepseek-ai/dsh-user-approval`, prepended before the Web UI forwarder.
- Detects IM-hosted sessions with `ctx.im.sessions.of(agent.session.id)`; every other session is delegated with `next()`.
- Resolves the target chat from `ctx.im.sessions.trigger(record.sessionId)` or a writable home binding.
- Publishes a plain Satori element tree through `ctx.im.send()`; QQ maps it to markdown + a custom keyboard, Lark to an interactive card.
- Consumes `im/button`, verifies chat, card message, session, and approver, then returns `allowed-once` / `rejected`.
- When `callId` is available, finds the matching `tool-call` block through `agent.session.deriveMessages()` and renders `arguments` in a `<pre>`; QQ markdown renders it as a fenced code block.
- Abort, timeout, send failure, and dropped buttons fail closed and never hang the turn.

The bundle has no runtime dependencies and does not modify DSH core or `ApprovalRequestEvent`.

## Requirements

- DeepSeek Harness `0.2.3-alpha.4`.
- `@deepseek-ai/dsh-im` `0.2.3-alpha.4`.
- An adapter implementing Satori buttons:
  - QQ: `@deepseek-ai/cordis-plugin-im-adapter-qq` `4.0.1-alpha.3` (markdown + keyboard);
  - Lark: `@deepseek-ai/cordis-plugin-im-adapter-lark` `4.0.1-alpha.3` (interactive card).
- A QQ application with markdown and custom-keyboard permissions.
- The target profile already mounts the IM host; this plugin does not install or configure it.

## Install

1. Mount `@deepseek-ai/dsh-im` and the desired adapter in the profile first.
2. Use **Plugins → Add plugin** and choose this directory, or declare the dependency and bundle in a test profile's `package.json`.
3. The bundle patch inserts the `im-session-approval` row with `inject: [im]`; it stays inert without `im`.
4. Optionally override the row's `config` in the profile's `cordis.patch.yml`. Missing fields are filled with defaults, so a partial override is enough:

```yaml
- id: im-session-approval
  config:
    allowGroups: true
    approvers: [ou_xxx, ou_yyy]
    timeoutMs: 600000
```

5. Restart or recompose the profile; look for `im-session-approval: active`.

> Keep the plugin's settings under `config:`. A row-level key such as `onTimeout` is ignored by the loader; the plugin then sees an empty config and uses its defaults.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | When false, only logs and registers nothing. |
| `timeoutMs` | `300000` | Click deadline, 1000–3600000 ms. |
| `onTimeout` | `unavailable` | Timeout outcome: `unavailable`, `cancelled`, `rejected`. |
| `allowGroups` | `false` | Whether group cards are allowed; C2C only by default. |
| `approvers` | `trigger-sender` | `trigger-sender`, `any-admitted`, or an array of platform user ids. |
| `fallback` | `unavailable` | Pre-send failure fallback: `unavailable` or `next`. Confirmed cards never call `next()`. |
| `quoteTrigger` | `true` | Quote the trigger message, preferring a passive reply where supported. |
| `statusMessage` | `true` | Publish a follow-up status line after a decision. |
| `maxPending` | `8` | Maximum simultaneous pending requests, 1–64. |
| `title` | `需要审批` | Card title. |
| `labels.allow` | `允许一次` | Allow button label. QQ truncates labels over 10 characters. |
| `labels.reject` | `拒绝` | Reject button label. |
| `args.enabled` | `true` | Show the tool-argument preview. |
| `args.maxChars` | `4096` | Argument character bound, 256–16384. The whole card is also capped at 3000 UTF-8 bytes, so this is an upper bound, not a guarantee. |
| `args.redact` | `true` | Recursively replace values under `token`/`secret`/`password`/`api_key`/`authorization`/`cookie` keys. Best-effort. |
| `args.showInGroups` | `false` | Whether group cards include arguments. |

### Approver semantics

- `trigger-sender`: only the sender of the message that started the turn may click. Without a trigger, the request is not sent to IM.
- `any-admitted`: trust the IM source's users allowlist; any user admitted by `im/button` may click.
- Array: only the listed platform user ids (surrounding whitespace is trimmed). Useful when a home chat has no trigger message.

### Failure semantics

- Pre-send failures (no chat, group not allowed, no safe approver, send throw/failure) use `fallback`.
- A confirmed card is never followed by `next()`, except when its buttons were dropped and `fallback: next`: the card cannot approve, so the request is delegated to the remaining answerers.
- A failed/uncertain/partial send with no stored card message is treated as pre-send and uses `fallback`; one that carries a stored card message is post-send and resolves `unavailable`. Timeout and abort resolve their configured outcome.
- If the approval timeout fires while the card send is still in flight, the bridge waits for the send and delegates to the remaining answerers (Web UI) instead of publishing a dead card. An abort has already been cancelled by the approval signal, so a late card gets a cancellation status instead.
- Non-IM sessions always use `next()`, preserving Web UI / ACP / SDK approval behavior.

## Flow

1. `approval/request` arrives with `agent`, `toolName`, optional `callId`, `reason`, and `signal`.
2. `sessions.of(agent.session.id)` returns the hosted record, or the request is delegated.
3. `sessions.trigger(record.sessionId)` supplies the trigger message; otherwise the writable home binding is used.
4. A group chat with `allowGroups: false` falls back.
5. The approver is resolved; `trigger-sender` without a trigger falls back.
6. The service-generated `ApprovalRequestId` is captured from the `approval/asked` session event; its 16-hex hash is the card token, and the full id is the `operationId`. If that event was not captured, a 16-hex callId hash plus an 8-hex nonce is used; collisions retry, up to three attempts.
7. Arguments are rendered when enabled: `deriveMessages()` → newest matching `tool-call.arguments` → pretty JSON, truncation, redaction. The whole card body is capped at 3000 UTF-8 bytes (title/tool/reason/labels/args), so long arguments are truncated to fit QQ's one-message markdown limit.
8. The card is sent with `session`, optional `quote`, and a stable `operationId`.
9. `im/button` resolves the pending request after verifying chat, `message.key`, `session`, and `user`.
10. Timeout/abort clean up pending state; `dispose` resolves everything `unavailable`.

> The `approval/request` event itself does not carry the audit `ApprovalRequestId`; the plugin listens to `session/event` for `approval/asked` to capture it before the request is dispatched. `callId` remains the fallback identity and the key for argument lookup.

## QQ official bot setup

1. Enable the QQ bot's `markdown` and `keyboard` options. The Bots page does not expose platform options (it edits name, access and the answering agent only), so use `ctx.imConnector.update(id, { options: { ...bot.options, markdown: true, keyboard: true } })` from a host plugin, or edit the bot's `options` in the `im_connector` storage record while DSH is stopped and restart. Both options are required: keyboards only work in markdown mode. Do not put them under the `im-connector-qq` plugin row: that plugin has no configuration and ignores it.

   One-off storage update (back up the file; stop DSH first, restart after):

   ```sh
   f=$(grep -R -l '"markdown"' ~/.dsh/storages/im_connector | head -1)
   jq '.options.markdown = true | .options.keyboard = true' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
   ```
2. Grant the QQ application both markdown and custom-keyboard (button) permissions.
3. Keep button labels at or below 10 characters; the defaults fit.
4. Keyboards are limited to 5 rows × 5 columns; disabled or overflowing buttons fall back to text.
5. QQ group passive-reply windows are 5 minutes by default; C2C is 60 minutes, with a bounded number of replies per message. A card sent late in a long turn may fail; use the fallback or `quoteTrigger: false` for an active message (still subject to platform quotas).
6. QQ has no message edit. After a decision the plugin can only publish a follow-up status line; the old card's buttons become inert when the pending entry disappears.

## Authorization and safety

- Default approval authority is the trigger sender; groups are off by default.
- Group cards are visible to the group. Enable `allowGroups` only if the approval content and arguments may be seen there.
- `args.redact` is best-effort; secrets embedded in a command string are not detected. C2C shows arguments by default; groups hide them by default.
- Logs never include argument bodies; diagnostic context is best-effort.
- Wrong user, chat, message, session, duplicate clicks, and stale clicks are ignored.

## Limitations

- No in-place card update: `dsh-im` exposes no generic edit/delete, and QQ has no message edit.
- Pending approvals are process-local; a DSH restart loses them, and old card clicks decide nothing.
- `callId` is optional; without it (or when history no longer contains the call), the card shows “arguments unavailable” and approval still works.
- `dsh-im` lives under `packages/experimental/im`; its API may change. This package pins `engines.dsh` to alpha.4.
- Automated tests use a fake IM host and do not cover real QQ/Lark rendering, permissions, passive windows, or quotas; those require a live sandbox bot.

## Verification

```sh
npm test
npm run check
```

Live verification (use a disposable profile and a QQ sandbox bot; do not modify the main profile):

1. Install `@deepseek-ai/dsh-im-bundle@0.2.3-alpha.4` and `@deepseek-ai/dsh-im-connector-qq@0.2.3-alpha.4`.
2. Bind a QQ bot and set `markdown: true`, `keyboard: true`.
3. Trigger a sandbox approval; confirm the C2C card shows tool, reason, argument code block, and both buttons.
4. Allow once: the tool continues; `approval/asked` + `approval/decided` record `allowed-once`.
5. Reject: the tool fails closed with `rejected`.
6. Click from a second account: ignored.
7. Short timeout/abort: the configured outcome is recorded and late clicks are ignored.
8. Groups off: fallback; groups on with explicit approvers: only listed users can decide.
9. Confirm the plugin title, description, icon, and README in the plugin detail page.

If no sandbox bot is available, mark steps 3–8 unverified; do not claim a live pass.

## License

MIT. See [LICENSE](LICENSE).
