# dsh-hub 协议与 Web UI 对接规范

## 1. 节点接入协议（Node <-> Hub）

`dsh-plugin-acp` 与 `hub-server` 之间基于 **ACP（JSON-RPC 2.0 over WebSocket）** 通信，具备两层能力：

### 1.1 连接模式与鉴权
- **正向连接（Hub -> Server）**：Hub 拨号 `wss://<node>:<port><listenPath>`，请求头携带 `Authorization: Bearer <token>`；节点使用 SHA-256 常量时间比对校验。
- **反向注册（Server -> Hub，穿透 NAT）**：内网节点拨号 `wss://<hub>/v1/nodes/register`，请求头携带：
  - `Authorization: Bearer <node-token>`
  - `x-dsh-node-id: <serverId>`
  - `x-dsh-node-name: <displayName>`
  - `x-dsh-plugin-version: 0.1.0`
- 无论正向还是反向，WS 建连后均由 Hub 侧的 `ClientSideConnection` 发起 `initialize` 驱动节点侧的 `AgentSideConnection`。WS 断连不会销毁节点上正在运行的 `dsh` agent。

### 1.2 标准 ACP 能力（兼容第三方 ACP 客户端）
- `initialize`：返回 `loadSession: true`、`sessionCapabilities: { list, resume, fork }`、`promptCapabilities.image: true`，并在 `agentCapabilities._meta.dsh` 宣告扩展能力。
- `session/list`、`session/new`、`session/load`、`session/resume`、`session/fork`、`session/prompt`、`session/cancel`、`session/set_mode`、`session/set_config_option`。
- `session/update` 映射：`agent_message_chunk`、`agent_thought_chunk`、`user_message_chunk`、`tool_call`、`tool_call_update`、`plan`、`session_info_update`。
- `session/request_permission`：未开启 `_dsh/events.subscribe` 时自动桥接标准 ACP 审批请求。

### 1.3 `_dsh/*` 扩展通道（保留全量 DSH 能力）
当 Hub 在 `initialize` 中检测到 `agentCapabilities._meta.dsh` 时，调用 `_dsh/events.subscribe` 开启全量无损通道：
- `_dsh/rpc`（extMethod）：透传 `dsh-host-apiproxy` 的全部 `RpcMethodMap`（包括 `session.prompt(mode: 'steer')`、`session.updateQueue`、`session.fork`、`session.history`、`session.models`、`session.selectModel`、`host.listDirectory`、`host.createDirectory`、`workspace.*`、`agentPreset.*`、`skill.list`、`goal.*`、`subagent.*`、`settings.*`、`credentials.*`、`llm.*`）。
- `_dsh/typert`（extMethod）：调用 `ctx.typertGateway.invoke(...)`（如 `pluginInventory/list`）。
- `_dsh/respond`（extMethod）：回传 `approval` 与 `question`（`AskUserQuestion` 多题表单）应答。
- `_dsh/export.read`（extMethod）：跨隧道读取 `session.export` ZIP 归档。
- `_dsh/mux.frame` / `_dsh/host.frame`（extNotification）：实时无损推送 `MuxFrame` 与 `HostFrame`。

---

## 2. Hub <-> 统一 Web UI 接口契约

所有 `/api/*` 请求在配置了 `webTokens` 时均需携带 `Authorization: Bearer <web-token>`。

| 接口 | 方法 | 用途 |
|---|---|---|
| `/healthz` | `GET` | 存活探针 |
| `/readyz` | `GET` | 就绪探针（含 `nodeCount` / `onlineCount`） |
| `/api/nodes` | `GET` | 获取全部已注册服务器节点及其状态、RTT、扩展能力 |
| `/api/nodes` | `POST` | 动态添加正向节点 `{ serverId, displayName?, url, token, tags? }` |
| `/api/nodes/:serverId` | `DELETE` | 移除节点并断开连接 |
| `/api/sessions` | `GET` | 跨服务器聚合会话列表（每条含 `serverId`, `serverName`, `sessionId`, `running`, `blank`, `title`, `cwd`, `agentPreset`, `projections`） |
| `/api/nodes/:serverId/rpc` | `POST` | 调用目标节点的 `dsh` 方法 `{ method, payload, rpcId? }` |
| `/api/nodes/:serverId/typert` | `POST` | 调用目标节点的 Typert 方法 `{ endpoint, args? }` |
| `/api/nodes/:serverId/respond` | `POST` | 响应审批或提问 `{ rpcId, kind: 'approval' \| 'question', payload }` |
| `/api/nodes/:serverId/session.export` | `GET` | 流式下载会话 ZIP（`?sessionId=...&includeDescendants=true`） |
| `/api/nodes/:serverId/acp` | `POST` | 直接透传标准 ACP 方法 `{ method, params }` |
| `/api/events` | `WS` | 统一多服务器下行事件流，每帧为 `HubDownlinkEvent` |

### `/api/events` 下行帧格式（`HubDownlinkEvent`）
- `channel: 'hub'`：`hub/node-status`、`hub/node-removed`
- `channel: 'host'`：来自 `serverId` 的 `HostFrame`（会话增删/状态翻转、Workspace 变更等）
- `channel: 'mux'`：来自 `serverId` 的 `MuxFrame`（`session/event`、`approval/requested`、`question/requested`、`session/queue`、`session/jobs`、`session/projection`）
- `channel: 'acp'`：纯 ACP 节点（非 `dsh`）的 `SessionNotification`

Web UI 可通过向 `/api/events` 发送控制消息按需过滤事件：
```json
{
  "type": "subscribe",
  "serverIds": ["gpu-server-01"],
  "sessionIds": ["<session-id>"]
}
```

## 服务端主 Agent 协调（原生 DSH）

- 网页主 Bot 只使用 `/api/mais-bot/chat` 及其子路径，通过 `nativeWeb.accounts` 绑定的原生 DSH 会话复用上下文。主对话、停止和模型管理不回退旧主会话，也不创建替代会话。完整配置见 [原生 DSH 部署指南](mais-native-web.md)。
- `coordinator.workers` 只配置允许执行的远程 ACP 节点和工作目录；`coordinator.policy` 限制派单、子会话数量及任务板、计划、记忆工具权限。恢复子会话只调用节点声明支持的 ACP `session/resume` 或 `session/load`。
- `coordinator.stateFile` 指向权限为 `0600` 的 SQLite 账本，CLI 默认 `./data/mais-coordinator.sqlite`；需支持 `node:sqlite` 的 Node.js，并由一个 Hub 进程独占。任务板、派单状态、用量、计划和记忆仍可通过 `/api/coordinator/tasks`、`state`、`usage`、`schedules` 和 `memory` 查询。用量只返回状态计数。
- CLI 保留 `dsh-hub mais state [requestId]`、`tasks`、`schedules`、`schedule <activate|cancel> <scheduleId>` 及 `memory [key]`，通过 `MAIS_URL` 和个人 `MAIS_USER_TOKEN` 鉴权；不再支持 `mais send` 或旧主会话取消命令。协调账本不保存主聊天历史。

- Mais Bot 的私有工具包括 `list_workers`、`list_children`、`list_tasks`、`create_task`、`update_task`、`delegate`、`delegate_many` 和 `handoff`。模型只接触配置生成的 `workerId`，不直接使用 Hub 内部 `serverId`；`handoff` 必须复用 `list_children` 返回的原有子会话，不创建替代会话。任务板状态只能由 Mais Bot 更新；接受派单、远程执行结束、任务完成是三个不同事实，网页端只读展示。`delegate_many` 只允许不同子会话并行派单；单个子会话仍按“同一主 Agent 会话 + 同一命名子会话”复用上下文。
- 计划工具包括 `list_schedules`、`create_schedule`、`cancel_schedule`。Mais Bot 创建的计划默认是 `paused` 草稿，必须由登录用户通过 Web/CLI 激活；首版支持未来一次执行或 1 分钟至 31 天的固定间隔，不接受任意 cron 或脚本。Hub 只在本地 SQLite 成功 claim 后执行，重启后按 `nextRunAt` 恢复，不补跑积压次数；已开始但回执丢失的执行不重放。主 Agent 忙时跳过本次，并在计划列表标记。计划仅保存最近一次的状态、轮次 ID 和最多 4000 字符的回复。取消计划只阻止后续触发，不停止进行中的轮次。
- 显式记忆工具包括 `remember`、`recall`、`forget`；记忆按登录账户隔离，首版最多 100 条、单条 2000 字符，拒绝明显的凭证类键名（不是秘密扫描器）。个人账户可通过 `GET /api/coordinator/memory` 或 `dsh-hub mais memory [key]` 查看，通过 `DELETE /api/coordinator/memory/:key` 删除，不会自动归档聊天。
- Web UI 已保留窄屏/键盘视口适配，并提供 `manifest.webmanifest`、192/512 图标和 standalone 安装入口；PWA 不缓存认证 API 响应，断线/登录失效仍由现有 Hub 鉴权和首页重定向处理。真正的远程浏览器/设备控制不等同于 PWA，仍需单独的受控通道。
- 通用 IM/Webhook 入口为 `POST /api/connectors/:connectorId/webhook`，使用自定义 `application/vnd.mais.webhook+json` 原文体，必须带 `X-Mais-Timestamp`（Unix 秒或毫秒）和 `X-Mais-Signature: sha256=HMAC_SHA256(secret, connectorId + "." + timestamp + "." + rawBody)`。消息格式为 `{ eventId, senderId, conversationType: "direct", text }`；连接器通过 `user` 映射到一个已登录账户，可选 `senderAllowlist` 和 HTTPS `replyUrl`。相同连接器的相同 `eventId` 只会进入一次主 Agent 轮次，不同内容复用 ID 返回冲突。示例见 `docs/examples/mais-webhook.json`。
- Telegram 入口使用 webhook secret header，并通过 `sendMessage` 回复，示例见 `docs/examples/mais-telegram-connector.json`。
- 飞书自建应用使用 `provider: "feishu"`，将 `docs/examples/mais-feishu-connector.json` 合入 Hub 配置；替换 `appId`、真实个人账户的 `userCreatedAt`、应用可见的发送者 `open_id`。给 Hub 注入示例中的 Encrypt Key、Verification Token 和 App Secret 环境变量。在飞书开放平台为应用启用机器人和收发消息权限，用 HTTP 回调方式订阅 `im.message.receive_v1`，回调指向 Mais 的 HTTPS `/api/connectors/<id>/webhook`。启用事件加密；URL 校验只回显经过 Verification Token 校验的挑战，不触发 Agent。消息处理要求有效的事件签名、对应应用、白名单人类发送者和私聊文本，不处理群聊。Hub 自动获取并刷新租户令牌，通过消息 Reply API 回复原消息；重复事件（即使重加密）不再次派单或回复。
- 远程执行因超时或断连变为 `unconfirmed`/`timed_out` 时不自动重试，也不替换会话。若原 ACP prompt 后续给出回执，Hub 只结算原 `runId`，不会把迟到结果写入新的派单；无法收到回执则保留未确认状态。网页可在任务板/派单记录中查看这些状态并打开已知的原远程会话。

## Mais Bot 共享现有远程会话（原生工具，默认无授权）

此路径独立于主 Agent 协调器。Mais Bot 的 DSH 原生工具用 HTTPS 调用 Mais；Mais 在服务端匹配 Bot 白名单，再复用到现有节点的 ACP `_dsh/rpc` 连接，不额外启动 MCP 服务。首版仅支持 Mais 已接入的 **DSH 节点**。

**内置 Mais Bot（工作台）：** 个人账户在卡片「更多操作 → 加入到 Mais Bot」点击一次即可加入，不需要管理员、外部 Bot 凭证或额外配置。名单按个人账户隔离；加入不会新建会话或发送消息。在工作台明确发送时才向选中的原会话入队。「从 Mais Bot 移除」立即取消通过该名单发起的后续访问，但不撤回已入队消息，也不改变个人对原会话的访问权限。Hub 复用 `botDispatchLedgerFile`，未设置时自动使用 `<usersFile>.mais-bot.sqlite`。`/api/mais-bot/sessions` 及其详情、消息接口使用个人登录，和独立 Bot 名单隔离。把会话加入工作台名单不会把它自动暴露给 DSH 主会话里的模型工具。

**独立 Bot：** 以下凭证接口和原生工具仍使用独立白名单。旧版网页通过 `manageFromWeb` 写入的名单仍可由对应的独立 Bot 凭证访问，不会自动转入任一人的内置名单。

| DSH 原生工具 | Mais 接口 | 行为 |
|---|---|---|
| `mais_list_shared_sessions` | `GET /api/bot-sessions` | 仅列出该凭证的未过期、可读授权，返回 `shareId`、标签、节点是否在线、是否可发送。不触发远端 RPC。 |
| `mais_read_session` | `GET /api/bot-sessions/:shareId?limit=15` | 返回会话运行状态和近期用户/助手纯文本；`limit` 为 1–30。有更多历史或服务端截断时 `hasMore` 为真。不会输出工具日志、附件或推理字段，也不会对会话文本中的敏感信息自动脱敏。 |
| `mais_send_message` | `POST /api/bot-sessions/:shareId/messages`，请求 `{ "text": "...", "requestId": "..." }` | 必须显式授予 `canSend: true`。仅向原会话普通入队，最多 4000 字符；不允许斜杠命令、中途插话、取消、审批或新建会话。`202` 仅表示节点确认入队，不表示任务执行成功。 |

**配置 Mais：** 将 `docs/examples/mais-bot-session-access.json` 中的 `botSessionAccess` 合入现有 Hub JSON 配置（该示例的占位符必须替换）。为每个 Bot 单独生成 `mais_share_` 前缀加 **32 字节随机数的小写十六进制**的凭证。Mais 配置只保存对完整凭证计算的 SHA-256 十六进制摘要；不要复用 Web Token、个人登录凭证或节点凭证。授权按 `shareId → (serverId, sessionId)` 指定；可选 `expiresAt` 为 UTC ISO 8601 时间（例如 `2026-12-31T00:00:00Z`）。修改配置内的授权或轮换凭证需要重新加载 Hub 配置。撤销不会撤回此前已入队的消息。

**配置 Mais Bot：** 使用运行在 DSH 模型模式下的 Bot。DS-Bot 仅作设计参考，不是运行时依赖。在受信任的专用 Bot 预设中增加 `docs/examples/mais-bot-preset/agent.cordis.yml` 的插件行，插件入口为 `@dsh-hub/dsh-plugin-acp/bot-tools`；保留原预设的其他配置。把凭证注入运行 Mais Bot 的 DSH 进程环境（默认 `MAIS_BOT_SESSION_TOKEN`），不要放进聊天、YAML 或日志。如果预设无法解析包名，使用已安装可信插件的 `dist/bot-tools.js` 绝对路径。不要把此行加到所有 Bot 共用的全局工具配置。若需要严格隔离凭证，使用独立运行进程；同一进程内多个 Bot 使用同一个预设时，不能假定有独立的环境凭证。

请求使用 `Authorization: Bearer <bot-token>`。部署时须为 Hub 一般 API 配置鉴权。Bot 只能使用分享接口，不能凭此令牌调用普通节点 API。节点不可用、会话不存在或入队结果不明时不会另建会话。入队结果不明时，先在 Mais 查看原会话，不自动重试，以免重复派送。服务端的 `canSend` 是管理员对该共享会话的预授权，并非逐条弹窗审批；原执行 Agent 的审批规则不变。

**发送回执与幂等：** 授予 `canSend: true` 前，必须设置 `botDispatchLedgerFile` 指向 Hub 可写的独立 SQLite 文件（需支持 `node:sqlite` 的 Node.js，如 Node 24；已有数据库文件应为 `0600`）。Bot 工具会在请求发出前生成 `requestId`，REST 调用者也应在请求前生成并保留它。同一 Bot 下 ID 绑定精确的共享目标和规范化消息的 SHA-256；改内容或目标会得到 `409`，不会再次发送。数据库保存回执和消息摘要，不存消息正文；不要清空回执文件，否则会丢失去重依据。

用 `GET /api/bot-sessions/:shareId/messages/:requestId` 或 `mais_read_session({ shareId, requestId })` 查回执：`sending` 为正在确认，`accepted` 为入队已确认，`unconfirmed` 为结果不明。重启遗留的发送意图视为 `unconfirmed`，不会自动重放。此账本只记录入队，不代表远程任务完成，也不恢复主／子 Agent 的会话上下文。

### Mais Bot 模型配置

- Provider、API Base URL、API Key 和模型目录由账号绑定的 DSH 原生设置管理；旧 `/api/mais-bot/models` 和 `/api/mais-bot/model-config` 已退役。
- 主 Bot 右侧详情使用 `GET/PUT /api/mais-bot/chat/default-model`。修改默认值不主动切换当前会话。
