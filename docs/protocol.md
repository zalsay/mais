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

### 1.4 Prompt outbox（节点确认后清账）
Hub 在 `initialize` 响应中检测到 `agentCapabilities._meta.maisPromptOutbox = { version: 1 }` 时启用持久 outbox：每个节点分别保存 `promptId`、`sessionId`、文本和状态（`pending` / `delivered`），仅在节点 ack 后删除。默认保存到 `<nodesFile>.prompts.json`，可用 `nodePromptOutboxFile` 或 `DSH_HUB_PROMPT_OUTBOX_FILE` 指定，文件权限 `0600`。

- Hub 在 `nodes.json` 中持久化最近一次 `agentInfo` 与 outbox 能力；Muse 类型节点（`agentInfo.name = "muse-agent-acp"`）或声明了 outbox 能力的节点离线后，`GET /api/nodes` 仍返回 `acceptsOfflinePrompts: true`，供 Web UI 判断是否允许排队发送。
- 对上述离线节点，`POST /api/nodes/:serverId/rpc` 的纯文本 `session.prompt` 会直接写入 outbox，返回 `{ rpcId, result: { ok: true, value: { accepted: true, queued: true } } }`；支持发送的 Mais Bot 共享会话也可通过 `POST /api/bot-sessions/:shareId/messages` 持久入队并返回 `202`。非 Muse 且未声明 outbox 能力的离线节点仍返回 `503 node_offline`，`mode: "steer"` 与附件不会离线排队。
- 离线 RPC 仅接收文本内容，图片附件需等节点上线后发送。新版 Muse 节点重连后通过 `node/pendingPrompts` 拉取并在完成后回 `node/ackPrompt`；旧版 Muse 节点不实现这两个扩展，由 Hub 在重连后通过标准 ACP `session/prompt` 逐条补发，并以 prompt 返回作为完成确认。
- 节点在每次隧道重连并完成 `initialize` 后主动调用 `node/pendingPrompts`，拉取该节点尚未确认的提示；按 `promptId` 去重入队，处理完成后调用 `node/ackPrompt`（`{ promptId, status }`）清账。
- Hub 在直发提示前先写入 outbox，并通过 ACP prompt 的 `_meta.maisPromptOutbox.promptId` 传递同一个 ID。节点按 `promptId` 精确去重，不再按“同会话同文本”合并。
- 连接断开时 Hub 保留未 ack 的提示；节点重连拉取后不会重复入队，已完成但 ack 丢失的提示会再次 ack。

---

## 2. Hub <-> 统一 Web UI 接口契约

所有 `/api/*` 请求在配置了 `webTokens` 时均需携带 `Authorization: Bearer <web-token>`。个人账户登录会话默认保存在 `usersFile` 同目录的 `auth-sessions.json`，也可通过 `DSH_HUB_AUTH_SESSIONS_FILE` 或 `authSessionsFile` 指定位置；文件只保存令牌的 SHA-256 摘要、账户标识和到期时间，权限为 `0600`。会话固定 7 天到期，退出登录会立即删除对应摘要，Hub 重启不会使仍有效的会话失效。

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

## 服务端主 Agent 协调（默认关闭）

- 左侧消息调用 `POST /api/coordinator/turn`，请求为 `{ "text": "..." }`，必须使用个人账户会话，不接受共享 Web Token。默认响应为 `application/x-ndjson`；请求 `Accept: text/event-stream` 时使用同一鉴权和同一轮次状态输出 SSE（事件名为 `text`、`worker`、`done`、`error`）。`text` 是主 Agent 文本增量，`worker` 标识执行节点、子会话 ID 和运行状态。这些事件不发到公共 `/api/events`。
- 每个登录账户在当前 Hub 进程里保留一个主 DSH 会话。每个节点有一个默认子会话；追派复用它，显式传入不同 `thread` 才会创建独立子会话。两层会话 ID 各自独立。完成任务的结果通过 MCP 工具返回主会话。不会回退到浏览器自动挑选目标。
- 执行端复用 Hub 的 ACP 连接，仅允许配置里的节点与绝对工作目录。现有执行节点审批流程不变。浏览器断开不会自动中止执行；刷新不会显示本地面板的历史文本，但 Hub 进程仍在时可以继续同一主会话。**配置账本后，Hub 会保存原主／子会话绑定。** 恢复仅调用节点声明支持的 ACP `session/resume` 或 `session/load`；默认示例的 DSH ACP automation 运行时不声明这些能力，所以原主会话不可恢复时明确报错，不尝试用新会话替代。
- Hub 配置 `coordinator.command`（ACP stdio 启动器）、`args`、隔离的 `cwd`、`passEnv`（必要的凭证环境变量名，不是值）及 `workers: [{ serverId, workerId?, cwd }]`。可选 `coordinator.model` 只在创建新主会话时选择 ACP 声明的 `model` 配置项；恢复旧会话不会偷偷换模型。`coordinator.policy.maxDelegationsPerTurn` 与 `maxChildren` 限制每轮派单和子会话上限；`taskBoard`、`schedules`、`memory` 可设为 `false` 禁用对应 Bot 工具，禁用 schedules 也会停止后台调度，但用户仍可查阅和清理已有数据。服务端本地工具端点动态监听回环地址，并为每个主进程单独密钥；不要把它代理到公网。兼容 DSH 组合见 `docs/examples/mais-coordinator.dsh.yml`；其中工具适配器在所需工具注册后确认 `/ready`，避免首条消息比工具先启动。用独立运行用户、数据目录和模型凭证部署，不复用其他 DSH 实例的配置或数据。

- `coordinator.stateFile` 指向权限为 `0600` 的 SQLite 文件，CLI 配置默认 `./data/mais-coordinator.sqlite`；需支持 `node:sqlite` 的 Node.js，并由一个 Hub 进程独占。`POST /api/coordinator/turn` 可携带 `requestId`，重复 ID 不会重新发起任务；原状态通过 `GET /api/coordinator/state?requestId=…` 查询。省略 ID 时服务端生成，通过 `X-Coordinator-Request-Id` 返回。
- CLI 可用 `dsh-hub mais send [requestId] < prompt.txt`、`dsh-hub mais state [requestId]`、`dsh-hub mais tasks`、`dsh-hub mais schedules`、`dsh-hub mais schedule <activate|cancel> <scheduleId>` 和 `dsh-hub mais cancel <requestId>`；`GET /api/coordinator/usage` 只返回按状态计数，不伪造 token/cost 用量。通过 `MAIS_URL` 与个人 `MAIS_USER_TOKEN` 复用同一 Web 鉴权，不创建第二套派单逻辑。命令只在明确收到 `done` 后结束；连接中断时先查 state，不能自动重试。
- `POST /api/coordinator/turn/:requestId/cancel` 只接受同一账户发出的当前轮次，`202` 仅表示发出取消请求。仅 ACP 返回取消才记录为已取消；本地截止时间记为 `timed_out`，中断及未能核实结果记为 `unconfirmed`，不能视为任务停止或完成。重启不重放未确认轮次。对未确认的子会话，核实 DSH 节点空闲后才允许后续派单；不能核实则拒绝。账本不存主消息或回复正文。
- Mais Bot 的私有工具包括 `list_workers`、`list_children`、`list_tasks`、`create_task`、`update_task`、`delegate`、`delegate_many` 和 `handoff`。模型只接触配置生成的 `workerId`，不直接使用 Hub 内部 `serverId`；`handoff` 必须复用 `list_children` 返回的原有子会话，不创建替代会话。任务板状态只能由 Mais Bot 更新；接受派单、远程执行结束、任务完成是三个不同事实，网页端只读展示。`delegate_many` 只允许不同子会话并行派单；单个子会话仍按“同一主 Agent 会话 + 同一命名子会话”复用上下文。
- 计划工具包括 `list_schedules`、`create_schedule`、`cancel_schedule`。Mais Bot 创建的计划默认是 `paused` 草稿，必须由登录用户通过 Web/CLI 激活；首版支持未来一次执行或 1 分钟至 31 天的固定间隔，不接受任意 cron 或脚本。Hub 只在本地 SQLite 成功 claim 后执行，重启后按 `nextRunAt` 恢复，不补跑积压次数；已开始但回执丢失的执行不重放。主 Agent 忙时跳过本次，并在计划列表标记。计划仅保存最近一次的状态、轮次 ID 和最多 4000 字符的回复。取消只阻止后续触发，进行中的轮次仍使用普通轮次取消接口。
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
| `mais_read_session` | `GET /api/bot-sessions/:shareId?limit=15` | 返回会话运行状态和近期用户/助手纯文本；`limit` 为 1–30。有更早的历史时，传回 `beforeSeq=nextBeforeSeq` 继续（过滤后本页可能为空）。正文因长度限制被裁剪时另标 `truncated: true`。不会输出工具日志、附件或推理字段，也不会对会话文本中的敏感信息自动脱敏。 |
| `mais_send_message` | `POST /api/bot-sessions/:shareId/messages`，请求 `{ "text": "...", "requestId": "..." }` | 必须显式授予 `canSend: true`。仅向原会话普通入队，最多 4000 字符；不允许斜杠命令、中途插话、取消、审批或新建会话。`202` 表示节点确认入队，或 Hub 已为支持 outbox 的离线节点持久入队；不表示任务执行成功。 |

**配置 Mais：** 将 `docs/examples/mais-bot-session-access.json` 中的 `botSessionAccess` 合入现有 Hub JSON 配置（该示例的占位符必须替换）。为每个 Bot 单独生成 `mais_share_` 前缀加 **32 字节随机数的小写十六进制**的凭证。Mais 配置只保存对完整凭证计算的 SHA-256 十六进制摘要；不要复用 Web Token、个人登录凭证或节点凭证。授权按 `shareId → (serverId, sessionId)` 指定；可选 `expiresAt` 为 UTC ISO 8601 时间（例如 `2026-12-31T00:00:00Z`）。修改配置内的授权或轮换凭证需要重新加载 Hub 配置。撤销不会撤回此前已入队的消息。

**配置 Mais Bot：** 使用运行在 DSH 模型模式下的 Bot。DS-Bot 仅作设计参考，不是运行时依赖。在受信任的专用 Bot 预设中增加 `docs/examples/mais-bot-preset/agent.cordis.yml` 的插件行，插件入口为 `@dsh-hub/dsh-plugin-acp/bot-tools`；保留原预设的其他配置。把凭证注入运行 Mais Bot 的 DSH 进程环境（默认 `MAIS_BOT_SESSION_TOKEN`），不要放进聊天、YAML 或日志。如果预设无法解析包名，使用已安装可信插件的 `dist/bot-tools.js` 绝对路径。不要把此行加到所有 Bot 共用的全局工具配置。若需要严格隔离凭证，使用独立运行进程；同一进程内多个 Bot 使用同一个预设时，不能假定有独立的环境凭证。

请求使用 `Authorization: Bearer <bot-token>`。部署时须为 Hub 一般 API 配置鉴权。Bot 只能使用分享接口，不能凭此令牌调用普通节点 API。节点不可用、会话不存在或入队结果不明时不会另建会话。入队结果不明时，先在 Mais 查看原会话，不自动重试，以免重复派送。服务端的 `canSend` 是管理员对该共享会话的预授权，并非逐条弹窗审批；原执行 Agent 的审批规则不变。

**发送回执与幂等：** 授予 `canSend: true` 前，必须设置 `botDispatchLedgerFile` 指向 Hub 可写的独立 SQLite 文件（需支持 `node:sqlite` 的 Node.js，如 Node 24；已有数据库文件应为 `0600`）。Bot 工具会在请求发出前生成 `requestId`，REST 调用者也应在请求前生成并保留它。同一 Bot 下 ID 绑定精确的共享目标和规范化消息的 SHA-256；改内容或目标会得到 `409`，不会再次发送。数据库保存回执和消息摘要，不存消息正文；不要清空回执文件，否则会丢失去重依据。

用 `GET /api/bot-sessions/:shareId/messages/:requestId` 或 `mais_read_session({ shareId, requestId })` 查回执：`sending` 为正在确认，`accepted` 为入队已确认，`unconfirmed` 为结果不明。重启遗留的发送意图视为 `unconfirmed`，不会自动重放。此账本只记录入队，不代表远程任务完成，也不恢复主／子 Agent 的会话上下文。

### Mais Bot 模型配置

- 个人中心和 Mais Bot 对话区共用 `GET /api/mais-bot/model-config`；`GET /api/mais-bot/models` 返回模型目录及选择能力。写入使用 `PUT /api/mais-bot/model-config`，请求只接受 `{ "action": "preferences", "models": [{ "id": "…", "name": "…", "selectable": true }], "defaultModel": null }` 或 `{ "action": "select", "model": "…" }`。显示名称、是否可选、个人默认和选择按登录账户保存在 `coordinator.stateFile` 账本；不涉及凭据、服务地址、全局 DSH 或远程 Agent 的模型。
- 可选服务端目录：`coordinator.models: [{ "id": "deepseek-v4-flash", "name": "DeepSeek V4 Flash", "provider": "deepseek-official" }]`。`id` 必须是 ACP 声明的选项值；`provider` 仅供展示，不改变 DSH 的 Provider 路由。配置目录后可在首次对话前选择，首次创建主会话时仍须获 ACP 确认；未配置目录则只展示当前 ACP 会话声明的选项。首轮使用手动选择、个人默认、`coordinator.model`、ACP 运行时默认的顺序；无可切换选项的 DSH 应在其 YAML 设定默认，不配置 Hub 的 ACP 强制选择项。
- 已有主会话只在空闲时通过 ACP `session/set_config_option` 切换。未确认不更新个人选择、不重建或自动替换主会话；Hub 尚未恢复原主会话时，可先保存目录里的模型；下次恢复原会话后，显式选择须经运行时确认后才发送消息。`sessionExists` 表示存在绑定，`sessionConnected` 表示会话已在 Hub 接入，`currentModel` 不使用待应用的选择填充。DSH 运行时未声明模型选项时，界面会禁用切换；用户仍可使用服务器为该运行时设定的默认模型。

### Mais Bot 原生 DSH 主 Agent

- `coordinator.transport` 可设为 `dsh-native`；如果未显式设置但配置了 `coordinator.dshNative.baseUrl`，Hub 也会自动选择原生路径。`coordinator.dshNative.baseUrl` 指向 Mais Bot 专用 DSH Web Host 的 `/api` 服务；Hub 使用原生 HTTP RPC 的 `session/create`、`session/projections`、`session/selectModel`、`session/prompt`、`session/wait` 与 `session/cancel` 控制主 Agent。模型选择器按需从 `session/modelCatalog` 读取最新目录，原生设置保存后可直接刷新，无需重启 Hub。恢复时使用原会话 ID，不调用创建接口。远程 DSH 节点仍使用现有 ACP WebSocket，不受此开关影响。
- 原生模式的默认模型来自专用 DSH 的 `session/modelCatalog`；Hub 不应用 `coordinator.model` 或旧账本中的个人默认模型。`coordinator.model` 仅用于 ACP 模式。
- `coordinator.dshNative.settingsUrl` 是个人中心打开的 DSH 原生配置页面地址。Provider、Base URL、API Key、模型目录和凭据均由该 DSH 实例的原生 settings/credentials 页面管理；Mais Hub 不复制或保存这些配置。
- Native DSH 的配置和数据目录必须独立于其他 DSH 实例；`baseUrl` 只允许受保护的本机或专用内网服务。部署完成后需用真实 DSH Web Host 验证 session create、两轮同主会话 prompt、模型切换和取消，再切换生产 `transport`。

### 原生 DSH 主 Agent 配置示例

```json
{
  "coordinator": {
    "transport": "dsh-native",
    "cwd": "/srv/mais-bot/workspace",
    "dshNative": {
      "baseUrl": "http://127.0.0.1:3080",
      "settingsUrl": "http://127.0.0.1:3080/"
    },
    "workers": []
  }
}
```

生产配置必须填写至少一个受控的远程 worker；示例中的 `workers: []` 只用于说明传输层。Native DSH 的 HTTP RPC 只应绑定本机或受保护内网，不能直接暴露到公网。
