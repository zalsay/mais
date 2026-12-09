# @dsh-hub/muse-agent-acp

把 Muse 个人智能体（竹子）接入 Mais 的协议层：一个独立运行的**纯 ACP 节点**。
原来的 A2A 任务服务已退役，Mais 是唯一的任务通道：从 Hub 发来的 prompt
进入节点本地的唤醒队列，Muse 运行时被唤醒后执行任务并回填结果，
结果以 ACP `agent_message_chunk` 回流到 Hub 与 Web UI。

## 工作方式

- ACP `session/prompt` 的文本进入本地**唤醒队列**（按 sessionId 一条在途）；
  Muse 运行时的唤醒钩子轮询本机控制口 `GET /pending` 取到任务并唤醒智能体，
  智能体通过 `POST /resolve` 发消息，正文以 `agent_message_chunk` 回流：
  - `state=in-progress` → 发出一条独立消息，保留本轮，可重复发送；
  - `state=completed` → 回复文本 + `end_turn`；
  - `state=input-required` → 回复文本 + `end_turn`（智能体在等追问，同一 session
    的下一条 prompt 自然续上）；
  - `state=failed` → 以失败信息拒绝 prompt。
- 取走未回填的任务在可见性窗口（默认 10 分钟）后重新变为待办，保证至少一次送达。
- ACP `session/cancel` 会丢弃该 session 的待办；`session/load` 按节点内保存的
  会话记录（用户/智能体消息）回放。Hub 断开不会取消正在执行的任务。
- 节点不声明 `_meta.dsh`，是标准纯 ACP 节点；Hub 按 `acp` 通道把它的
  `session/update` 转发给 Web UI。暂不支持图片/音频 prompt 与 session 模式切换。

## 唤醒控制口（仅本机）

| 接口 | 说明 |
|---|---|
| `GET /pending` | 取待办 prompt（取走即进入可见性窗口） |
| `POST /resolve` | `{ sessionId, taskId?, text, state? }` 发出消息或结束本轮，`state` ∈ `in-progress` / `completed` / `input-required` / `failed` |
| `GET /healthz` | `{ status, pending }` |
| `POST /proactive` | `{ text }` 主动消息：写入专属的「主动消息」会话并立即经隧道发出（断线时先落盘、重连后补发），不需要任何待办 prompt |

多条回复使用 `/pending` 返回的同一个待办 `id` 作为 `taskId`：

```jsonl
{"sessionId":"…","taskId":"…","state":"in-progress","text":"收到了。"}
{"sessionId":"…","taskId":"…","state":"in-progress","text":"初步检查已完成。"}
{"sessionId":"…","taskId":"…","state":"completed","text":"这是最终结果。"}
```

`in-progress` 必须携带 `taskId` 和非空正文；同一轮的结束请求也须带这个 ID，迟到的旧请求不会作用到新一轮。旧的单条回复调用仍可只传 `sessionId` 和 `text`，默认结束本轮。多条回复不是多轮并发：单个会话仍只有一轮在途。

多条回复使用 `/pending` 返回的同一个待办 `id` 作为 `taskId`：

```jsonl
{"sessionId":"…","taskId":"…","state":"in-progress","text":"收到了。"}
{"sessionId":"…","taskId":"…","state":"in-progress","text":"初步检查已完成。"}
{"sessionId":"…","taskId":"…","state":"completed","text":"这是最终结果。"}
```

`in-progress` 必须携带 `taskId` 和非空正文；同一轮的结束请求也须带这个 ID，迟到的旧请求不会作用到新一轮。旧的单条回复调用仍可只传 `sessionId` 和 `text`，默认结束本轮。多条回复不是多轮并发：单个会话仍只有一轮在途。

## 连接模式

### 方式 A：反向注册（内网/NAT，推荐）

用 Mais 添加节点时签发的 API Key 主动注册并建立授信隧道：

```sh
export MUSE_HUB_URL="https://hub.example.com"
export MUSE_HUB_API_KEY="<api-key-issued-by-mais>"
export MUSE_NODE_NAME="竹子 · Muse"
node packages/muse-agent-acp/dist/cli.js
```

节点先 `POST /v1/nodes/register` 换取连接凭证，再连 `/v1/nodes/connect`，
带心跳与指数退避自动重连；凭证被拒（401/403/1008）时自动重新注册。
出站连接遵循标准代理环境变量（`HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`）：
WebSocket 隧道显式使用代理，注册用的 fetch 需要进程带 `NODE_USE_ENV_PROXY=1`。

### 方式 B：正向监听（Hub 主动拨号）

```sh
export MUSE_ACP_TOKENS='[{"id":"hub","token":"<node-token>"}]'
# 或预哈希摘要：MUSE_ACP_TOKEN_DIGESTS='[{"id":"hub","sha256":"<sha256-of-token>"}]'
node packages/muse-agent-acp/dist/cli.js   # 默认监听 ws://127.0.0.1:9481/acp
```

然后在 Hub 的 `staticNodes` 里把该地址加为静态节点（或用 Web UI 动态添加）。

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `MUSE_NODE_ID` | `muse-main` | 正向模式节点 ID（反向模式由 Hub 下发） |
| `MUSE_NODE_NAME` | `竹子 · Muse` | Web UI 显示名 |
| `MUSE_ACP_HOST` / `MUSE_ACP_PORT` / `MUSE_ACP_PATH` | `127.0.0.1` / `9481` / `/acp` | 正向监听（PORT=0 关闭） |
| `MUSE_ACP_TOKENS` / `MUSE_ACP_TOKEN_DIGESTS` | — | 正向模式入站鉴权（JSON 数组） |
| `MUSE_HUB_URL` / `MUSE_HUB_API_KEY` | — | 反向注册地址与 API Key |
| `MUSE_WAKE_HOST` / `MUSE_WAKE_PORT` | `127.0.0.1` / `9482` | 唤醒控制口（PORT=0 关闭，关了 prompt 无人执行） |
| `MUSE_WAKE_VISIBILITY_MS` | `600000` | 取走未回填任务的可见性窗口 |
| `MUSE_WAKE_STATE_FILE` | — | 队列落盘文件（JSON）：待办 prompt 与会话记录持久化，进程重启后恢复，回复改走当前连接发出 |
| `MUSE_PROMPT_TIMEOUT_MS` | `1800000` | 单条 prompt 最长等待（超时丢弃待办并报错） |

## 开发

```sh
pnpm --filter @dsh-hub/muse-agent-acp build
pnpm --filter @dsh-hub/muse-agent-acp typecheck
pnpm vitest run packages/muse-agent-acp
```
