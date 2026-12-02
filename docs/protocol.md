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

## 服务端主 Agent 协调（默认关闭）

- 左侧消息调用 `POST /api/coordinator/turn`，请求为 `{ "text": "..." }`，必须使用个人账户会话，不接受共享 Web Token。响应为 `application/x-ndjson`：`text` 是主 Agent 文本增量，`worker` 标识执行节点、子会话 ID 和运行状态，`done` 或 `error` 结束本轮。这些事件不发到公共 `/api/events`。
- 每个登录账户在当前 Hub 进程里保留一个主 DSH 会话。每个节点有一个默认子会话；追派复用它，显式传入不同 `thread` 才会创建独立子会话。两层会话 ID 各自独立。完成任务的结果通过 MCP 工具返回主会话。不会回退到浏览器自动挑选目标。
- 执行端复用 Hub 的 ACP 连接，仅允许配置里的节点与绝对工作目录。现有执行节点审批流程不变。浏览器断开不会自动中止执行；刷新不会显示本地面板的历史文本，但 Hub 进程仍在时可以继续同一主会话。**当前不支持 Hub 或主 DSH 进程重启后的会话恢复**；运行时失联会报错，不尝试用新会话替代现有 ID。
- Hub 配置 `coordinator.command`（ACP stdio 启动器）、`args`、隔离的 `cwd`、`passEnv`（必要的凭证环境变量名，不是值）及 `workers: [{ serverId, cwd }]`。服务端本地工具端点动态监听回环地址，并为每个主进程单独密钥；不要把它代理到公网。兼容 DSH 组合见 `docs/examples/mais-coordinator.dsh.yml`；其中工具适配器在两项工具注册后确认 `/ready`，避免首条消息比工具先启动。用独立运行用户、数据目录和模型凭证部署，不复用其他 DSH 实例的配置或数据。
