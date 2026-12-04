# @dsh-hub/muse-agent-acp

把 Muse 个人智能体（竹子）接入 Mais 的协议层：一个独立运行的**纯 ACP 节点**，
将智能体的 A2A 任务服务（JSON-RPC）桥接为 ACP（Agent Client Protocol），
从而和各台 `dsh` 节点一起出现在 Mais Hub 与 Web UI 里。

## 工作方式

- ACP `session/new` 生成的 sessionId **直接等于** A2A 的 contextId：
  Hub 断线重连、节点重启后都能凭 sessionId 重新接回同一上下文。
- ACP `session/prompt` → A2A `message/send` 创建任务；节点轮询 `tasks/get`，
  任务完成后把智能体的回复以 `agent_message_chunk` 回流：
  - `completed` / `input-required` → 回复文本 + `end_turn`（后者表示智能体在等追问，
    同一 session 的下一条 prompt 会自动续上原任务）；
  - `canceled` → `cancelled`；`failed` → 以失败信息拒绝 prompt；`auth-required` → `refusal`。
- ACP `session/cancel` → A2A `tasks/cancel`；`session/load` 会按 A2A 任务的
  history 回放用户/智能体消息。Hub 断开不会取消正在执行的 A2A 任务。
- 节点不声明 `_meta.dsh`，是标准纯 ACP 节点；Hub 按 `acp` 通道把它的
  `session/update` 转发给 Web UI。暂不支持图片/音频 prompt 与 session 模式切换。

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
| `MUSE_A2A_URL` | `http://127.0.0.1:9877/` | A2A 服务地址 |
| `MUSE_A2A_TOKEN` | — | A2A Bearer token（优先于配置文件） |
| `MUSE_A2A_CONFIG` | `~/workspace/a2a/config.json` | 从该文件的 `token` 字段读取 A2A 凭证（启动时读取，不打印） |
| `MUSE_A2A_POLL_MS` | `2000` | 任务轮询间隔 |
| `MUSE_PROMPT_TIMEOUT_MS` | `1800000` | 单条 prompt 最长等待（超时自动取消任务） |

## 开发

```sh
pnpm --filter @dsh-hub/muse-agent-acp build
pnpm --filter @dsh-hub/muse-agent-acp typecheck
pnpm vitest run packages/muse-agent-acp
```
