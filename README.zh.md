# dsh-im-session-approval

把 DeepSeek Harness 的 `approval/request` 从 IM 托管会话投递到对应 IM 聊天，以带「允许一次 / 拒绝」按钮的卡片让用户审批；可选展示工具参数。

## 它做什么

- 监听 `@deepseek-ai/dsh-user-approval` 的 `approval/request` waterfall，并以 `prepend` 排在 Web UI 转发器之前。
- 用 `ctx.im.sessions.of(agent.session.id)` 判断会话是否由 IM 托管；不是则 `next()`。
- 用 `ctx.im.sessions.trigger(record.sessionId)` 或可写 home binding 定位 chat。
- 用 `ctx.im.send()` 发送普通 Satori 元素树；QQ 映射为 markdown + 自定义键盘，Lark 映射为交互卡片。
- 用 `im/button` 接收点击，校验 chat、卡片 message、session、审批人后返回 `allowed-once` / `rejected`。
- `callId` 可用时，用 `agent.session.deriveMessages()` 找到对应 `tool-call` 块，把 `arguments` 放进 `<pre>`；QQ markdown 会渲染为围栏代码块。
- abort、超时、发送失败、按钮降级都会 fail closed，不会永久挂起。

本 bundle 无运行时依赖，也不修改 DSH 核心或 `ApprovalRequestEvent`。

## 要求

- DeepSeek Harness `0.2.3-alpha.4`。
- `@deepseek-ai/dsh-im` `0.2.3-alpha.4`。
- 一个实现 Satori button 的适配器：
  - QQ：`@deepseek-ai/cordis-plugin-im-adapter-qq` `4.0.1-alpha.3`（markdown + keyboard）；
  - Lark：`@deepseek-ai/cordis-plugin-im-adapter-lark` `4.0.1-alpha.3`（交互卡片）。
- QQ 应用已开通 markdown 和自定义键盘（按钮）权限。
- 目标 profile 已挂载 IM host；本插件不安装或配置 IM host / QQ 凭据。

## 安装

1. 在 profile 中先挂载 `@deepseek-ai/dsh-im` 和对应适配器。
2. 用 **Plugins → Add plugin** 选择本目录，或在测试 profile 的 `package.json` 中声明依赖与 bundle。
3. 本 bundle 的 `cordis.patch.yml` 插入一行 `im-session-approval`，`inject: [im]`；没有 `im` 时保持 inert。
4. 可选：在 profile 的 `cordis.patch.yml` 中覆盖该行的 `config`。缺省字段由插件补默认值，因此只写要改的字段即可：

```yaml
- id: im-session-approval
  config:
    allowGroups: true
    approvers: [ou_xxx, ou_yyy]
    timeoutMs: 600000
```

5. 重启或重载 profile；日志出现 `im-session-approval: active` 即生效。

> 插件配置必须放在 `config:` 下。像 `onTimeout` 这样写在 row 顶层的字段会被 loader 忽略；插件看到的是空配置并使用默认值。

## 配置

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 关闭时只记日志，不注册监听器。 |
| `timeoutMs` | `300000` | 等待点击的毫秒数，1000–3600000。 |
| `onTimeout` | `unavailable` | 超时 outcome：`unavailable`、`cancelled`、`rejected`。 |
| `allowGroups` | `false` | 是否允许群聊卡片；默认只允许 C2C。 |
| `approvers` | `trigger-sender` | `trigger-sender`、`any-admitted`，或平台用户 id 数组。 |
| `fallback` | `unavailable` | 卡片发送前的失败：`unavailable` 或 `next`。发送后的失败不会 `next()`。 |
| `quoteTrigger` | `true` | 发送卡片时引用触发消息，尽量走被动回复。 |
| `statusMessage` | `true` | 决定后发一条「已允许 / 已拒绝 / 已超时」状态消息。 |
| `maxPending` | `8` | 同时等待的审批上限，1–64；超出时新请求降级。 |
| `title` | `需要审批` | 卡片标题。 |
| `labels.allow` | `允许一次` | 允许按钮文案。QQ 超过 10 字会被截断。 |
| `labels.reject` | `拒绝` | 拒绝按钮文案。 |
| `args.enabled` | `true` | 是否展示工具参数。 |
| `args.maxChars` | `4096` | 参数字符上限，256–16384。整张卡片另外限制在 3000 UTF-8 字节内，因此这是上限而不是保证值。 |
| `args.redact` | `true` | 对 `token`/`secret`/`password`/`api_key`/`authorization`/`cookie` 等 key 做递归脱敏；best-effort。 |
| `args.showInGroups` | `false` | 群聊卡片是否展示参数；默认不展示。 |

### 审批人语义

- `trigger-sender`：只允许触发本轮 turn 的消息发送者点击；没有 trigger 时不发卡。
- `any-admitted`：信任 IM source 的 users allowlist；任何被 `im/button` 放行的用户可点。
- 字符串数组：只允许列出的平台用户 id（会自动 trim）；可以用于没有 trigger 的 home chat。

### 失败语义

- 卡片发送前失败（无 chat、群聊未允许、无安全审批人、send 抛错/失败）→ 按 `fallback`。
- 已确认发送的卡片之后不会调用 `next()`，唯一例外是按钮被降级且 `fallback: next`：卡片无法审批，因此把请求交给剩余 answerer（如 Web UI）。
- failed/uncertain/partial 且没有已存储卡片消息时，按发送前失败处理并走 `fallback`；带有已存储卡片消息时按发送后失败处理，返回 `unavailable`。超时和 abort 返回各自配置的 outcome。
- 审批 timeout 触发时如果卡片还在发送中，会等 send 结束后委托给剩余 answerer（Web UI），不再留下无状态的死卡。abort 已经被 approval signal 取消，无法再交 Web UI；晚到的卡片会补一条“审批已取消”状态。
- 非 IM 会话始终 `next()`，不改变原有 Web UI / ACP / SDK 审批行为。

## 工作流程

1. `approval/request` 到达（`agent`、`toolName`、可选 `callId`/`reason`/`signal`）。
2. `sessions.of(agent.session.id)` 找到 hosted record；找不到就 `next()`。
3. `sessions.trigger(record.sessionId)` 取触发消息；没有 trigger 时用可写 home binding。
4. 群聊且 `allowGroups: false` → 降级。
5. 解析审批人；`trigger-sender` 但没有 trigger → 降级。
6. 从 `approval/asked` session event 捕获 service 生成的 `ApprovalRequestId`；按钮 token 用它的 16 位 hash，`operationId` 用完整 id。若没捕获到该 event，才退回 callId hash + 8 位 nonce；冲突时重试，最多 3 次。
7. 生成参数预览（如果配置允许）：`deriveMessages()` → 最新的匹配 `tool-call.arguments` → pretty JSON / 截断 / 脱敏。整张卡片正文限制在 3000 UTF-8 字节（标题/工具/原因/label/参数），因此长参数会按 QQ 单条 markdown 限制提前截断。
8. 构建卡片并用 `ctx.im.send()` 发送，带 `session`、可选 `quote`、稳定 `operationId`。
9. 点击到达 `im/button`：解析 token，校验 chat、`message.key`、`session`、`user`，然后 resolve。
10. 超时/abort 清理 pending；`dispose` 把所有未决请求 resolve 为 `unavailable`。

> `approval/request` 的事件本身不带 `ApprovalRequestId`；插件监听 `session/event` 的 `approval/asked`，在 request 派发前捕获它。`callId` 仍是 fallback 身份和参数查找 key。

## QQ 官方 Bot 设置

1. 开启 QQ bot 的 `markdown` 和 `keyboard`。Bots 页不暴露平台 options（只编辑名称、访问范围和回答 agent），因此用 host plugin 调 `ctx.imConnector.update(id, { options: { ...bot.options, markdown: true, keyboard: true } })`，或在 DSH 停止时直接改 `im_connector` 存储里的 bot `options` 再重启。缺一不可：`keyboard` 只在 markdown 模式生效。不要把这两个选项写在 `im-connector-qq` 插件行上：该插件没有配置，会忽略它。

   一次性改存储（先备份；停 DSH，改完重启）：

   ```sh
   f=$(grep -R -l '"markdown"' ~/.dsh/storages/im_connector | head -1)
   jq '.options.markdown = true | .options.keyboard = true' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
   ```
2. 在 QQ 开放平台为应用开通 markdown 权限和自定义键盘（按钮）权限。
3. 卡片按钮 label 建议不超过 10 个字符（默认「允许一次」「拒绝」满足）。
4. 键盘最多 5 行 × 5 列；按钮被禁用或超出时会被降级为文本。
5. QQ 群聊被动回复窗口默认 5 分钟、C2C 默认 60 分钟；每条消息的被动回复次数有限。长时间 turn 的卡片可能发送失败，此时按 `fallback` 处理；可设 `quoteTrigger: false` 改用主动消息（仍受平台配额限制）。
6. QQ 平台没有消息编辑能力，适配器只支持撤回。决定后只能发一条后续状态消息，旧卡片按钮会因 pending 消失而失效。

## 授权与安全

- 默认只让触发消息的发送者审批；群聊默认关闭。
- 群聊卡片对群内可见；开启 `allowGroups` 前请确认审批内容和参数可以出现在该群。
- `args.redact` 只是 best-effort：命令行字符串里的秘密不会被 key 规则识别。C2C 默认展示参数；群聊默认不展示。
- 日志不会记录参数正文；诊断上下文是 best-effort。
- 错误用户、错误 chat、错误 message、错误 session、重复点击、过期点击都会被忽略。

## 限制

- 卡片不能原地更新（`dsh-im` 公共 API 没有 edit/delete；QQ 平台本身也没有消息编辑）。
- pending 审批是进程内状态；DSH 重启后不会恢复，旧卡片点击无效。
- `callId` 是可选的；缺失或历史中找不到时，卡片显示「参数不可用」，审批仍可完成。
- `dsh-im` 位于 monorepo 的 `packages/experimental/im`，版本升级可能改 API；本包用 `engines.dsh` 固定 alpha.4。
- 本仓库的自动化测试使用 fake IM，不覆盖真实 QQ/Lark 渲染、平台权限、被动回复窗口和配额；这些需要真机验证。

## 验证

```sh
npm test
npm run check
```

真机验证（需要一次性测试 profile + QQ sandbox bot，不要直接改主 profile）：

1. 安装 `@deepseek-ai/dsh-im-bundle@0.2.3-alpha.4` 和 `@deepseek-ai/dsh-im-connector-qq@0.2.3-alpha.4`。
2. 绑定 QQ bot，设置 `markdown: true`、`keyboard: true`。
3. 触发一个需要审批的 sandbox 命令；确认 C2C 卡片含工具、原因、参数代码块、两个按钮。
4. 点「允许一次」：工具继续，审计 `approval/asked` + `approval/decided` 的 outcome 为 `allowed-once`。
5. 点「拒绝」：工具失败关闭，outcome 为 `rejected`。
6. 用第二个账号点击：应被忽略。
7. 短超时/abort：得到配置的 outcome，晚到点击无效。
8. 群聊关闭时降级；开启 + 显式 approvers 时只有指定用户能批。
9. 检查插件详情中的标题、描述、图标和 README。

如果没有 sandbox bot，以上 3–8 只能标记为「未验证」，不要声称已通过。

## License

MIT。见 [LICENSE](LICENSE)。
