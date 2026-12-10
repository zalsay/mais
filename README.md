# Mais

将多台服务器上的 DeepSeek Harness (`dsh`) 服务接入 **ACP（Agent Client Protocol）** 协议，并通过统一的 **Mais** 汇聚网关向 Web UI 呈现与交互。

## 工程结构

| 包 | 路径 | 职责 |
|---|---|---|
| `@dsh-hub/protocol` | [`packages/protocol`](packages/protocol) | ACP + `_dsh/*` 扩展协议类型、Bearer SHA-256 鉴权工具、WebSocket JSON-RPC Stream 适配器 |
| `@dsh-hub/dsh-plugin-acp` | [`packages/dsh-plugin-acp`](packages/dsh-plugin-acp) | 安装到每台 `dsh` 服务器的外部 npm 插件，支持正向 WS 监听与内网/NAT 反向主动注册 |
| `@dsh-hub/hub-server` | [`packages/hub-server`](packages/hub-server) | 中心汇聚网关：管理正向/反向节点连接池、聚合跨服务器会话，并为统一 Web UI 提供 HTTP/WS API 与静态托管 |
| `@dsh-hub/muse-agent-acp` | [`packages/muse-agent-acp`](packages/muse-agent-acp) | Muse 个人智能体（竹子）的 ACP 节点：纯 ACP 节点接入 Hub（正向监听 / 反向注册），prompt 经本地唤醒队列由智能体运行时执行 |
| `@dsh-hub/web-ui` | [`packages/web-ui`](packages/web-ui) | 基于 Vue 3 + Tailwind CSS 的绿色极光液态玻璃多服务器统一 Web 控制台 |

详细协议与 Web UI 接口契约见 [docs/protocol.md](docs/protocol.md)。

MiniMax Code 或其他支持 ACP stdio 的 CLI 可通过 [通用 stdio 桥接](docs/acp-stdio-bridge.md)作为正向节点接入。

---

## 快速开始

### 1. 构建与测试

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

### 2. 在远端 `dsh` 服务器安装外部插件

在每台需要接入的服务器上执行：

```sh
dsh plugin --profile web add @dsh-hub/dsh-plugin-acp
```

`dsh plugin` 会自动识别插件 `package.json` 中的 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 并将其加入 `web` profile。

#### 方式 A：内网/NAT 服务器（反向主动注册到 Hub）

在 DSH 网页的「插件 → Mais 连接配置」中，首次配置的服务地址默认为 `https://mais.meetlife.com.cn`，可改为自定义地址。填入 Mais 签发的 API Key 并保存即可连接。「重新连接」只重建反向连接，使用已保存的地址和密钥；清空地址并保存可断开连接。

```sh
export DSH_ACP_NODE_ID="gpu-server-01"
export DSH_ACP_NODE_NAME="内网训练机 01"
export DSH_ACP_HUB_URL="wss://hub.example.com/v1/nodes/register"
export DSH_ACP_HUB_TOKEN="<node-registration-token>"
dsh --profile web
```

#### 方式 B：公网/内网直连服务器（Hub 主动拨号）

```sh
export DSH_ACP_NODE_ID="cloud-node-01"
export DSH_ACP_NODE_NAME="云端服务器 01"
export DSH_ACP_LISTEN_HOST="0.0.0.0"
export DSH_ACP_LISTEN_PORT="9421"
export DSH_ACP_TOKEN_DIGESTS='[{"id":"hub","sha256":"<sha256-of-token>"}]'
dsh --profile web
```

> 若服务器无需本地前端页面，可使用 `packages/dsh-plugin-acp/cordis.headless.patch.yml` 在 `dsh-base` 之上组成无头节点 profile。

### 3. 启动 Hub 汇聚网关与 Vue 3 Web UI

```sh
# 开发模式同时启动前端热更新（默认代理 /api 到 127.0.0.1:4080）：
pnpm --filter @dsh-hub/web-ui dev

# 生产模式直接由 hub-server 托管构建后的 packages/web-ui/dist：
node packages/hub-server/dist/cli.js --config hub.config.json
```

`hub.config.json` 示例：

```json
{
  "host": "0.0.0.0",
  "port": 4080,
  "nodesFile": "./data/nodes.json",
  "usersFile": "./data/users.yaml",
  "webTokens": [{ "id": "web-ui", "token": "replace-with-web-token" }],
  "nodeTokens": [{ "id": "nat-nodes", "token": "replace-with-node-registration-token" }],
  "staticNodes": [
    {
      "serverId": "cloud-node-01",
      "displayName": "云端服务器 01",
      "url": "wss://cloud-node-01.example.com:9421/acp",
      "token": "replace-with-node-token",
      "tags": ["cloud"]
    }
  ]
}
```

### 4. 用户账号管理（YAML）

用户账号以 `scrypt` 加盐哈希形式保存在 `users.yaml`（默认 `./data/users.yaml`）：

```sh
# 命令行添加管理员账号（也可直接在 Web UI 首次打开时初始化）
node packages/hub-server/dist/cli.js user add admin your-password --admin
```
