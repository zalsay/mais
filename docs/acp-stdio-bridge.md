# 将 stdio ACP CLI 接入 Mais Worker

`dsh-acp-stdio-bridge` 在 CLI 所在机器上独立运行。Mais Hub 按现有**正向节点**协议连到桥接器；桥接器把每条 WebSocket JSON-RPC 消息写成一行送到子进程 stdin，并把 stdout 的每行 JSON-RPC 消息作为一个 WebSocket 文本帧送回 Hub。请求、响应、通知和 Agent 发起的审批走同一连接；桥接不翻译私有方法，也不自动为 Mais 添加私有能力。

```text
Mais Hub (ACP Client)  -- WebSocket + Bearer -->  dsh-acp-stdio-bridge  <-- stdio -->  CLI (ACP Agent)
```

## 配置与启动

从仓库根目录构建：

```bash
pnpm --filter @dsh-hub/hub-server build
```

用服务管理器或本机密钥环境设置 `DSH_ACP_BRIDGE_TOKEN`，值为不含空白的随机密钥。用编译后的入口启动（安装包提供同名 bin `dsh-acp-stdio-bridge`）：

```bash
node packages/hub-server/dist/acp-stdio-bridge-cli.js docs/examples/minimax-acp-stdio-bridge.json
```

[MiniMax 样例](examples/minimax-acp-stdio-bridge.json) 使用 `npx -y @minimax-ai/code-acp@0.8.2 acp`。长期运行建议先安装并登录 CLI，避免首次连接时下载；可改成 `"command": "/absolute/path/to/mcode", "args": ["acp"]`。用**运行桥接的系统账户和同一个 MiniMax 数据目录**，事先通过 MiniMax CLI 登录对应区域。Hub 不接管 MiniMax 登录或 ACP `authenticate`；不能将 MiniMax API Key 当作节点 token，也不能只把 API Key 传进来就认为完成登录。初次 `npx` 启动可能需要下载；`initialize` 回包不是 CLI 或上游模型已经就绪的证明。

换其他 CLI，只改 `command`、`args`、`cwd` 和 `passEnv`。命令由本地管理员配置，不经过 shell，也不能由 WebSocket 请求改写。普通交互式终端 CLI、只输出日志或使用另一种 JSON 协议的 CLI 需要先由该 CLI 的适配器提供 ACP stdio Agent 入口；不能直接当作 ACP Agent。Windows 上建议用可直接启动的 `.exe`，或配置 `node.exe` 加入口脚本，不要把 `.cmd` 当作可执行文件传入。

| 配置 | 含义 |
|---|---|
| `command`, `args` | 可执行文件和独立参数数组，支持 PATH 查找或绝对路径。 |
| `cwd` | 可选，子进程启动目录，必须是绝对路径。省略时继承桥接进程目录；ACP 建会话请求里的 `cwd` 仍由 Hub 发送，应该填写 CLI 所在机器上真实、授权的工作目录。 |
| `passEnv` | 允许传入子进程的环境变量名列表。默认仅传 `PATH`（Windows 还传 `SystemRoot`）；按需加入该 CLI 的 HOME、缓存、代理及凭据变量。节点 token 不下传。 |
| `host`, `port`, `path` | 默认 `127.0.0.1:9482/acp`。 |
| `maxMessageBytes` | 双方向单条消息上限，默认 32 MiB，也不可配置得更高。stdout 必须只写 UTF-8 ACP JSON-RPC 行，日志走 stderr。 |

## 加入 Hub

在 Mais 的节点管理中添加正向节点，URL 填 `ws://127.0.0.1:9482/acp`（仅当 Hub 与桥接同机），Token 填桥接使用的 `DSH_ACP_BRIDGE_TOKEN`。也可以把以下项合入 Hub 的 JSON 配置 `staticNodes`；若要用于 Mais 协调任务，再将同一个 `serverId` 加入原有的 `coordinator.workers`。

```json
{
  "staticNodes": [
    {
      "serverId": "minimax-code",
      "displayName": "MiniMax Code",
      "url": "ws://127.0.0.1:9482/acp",
      "token": "<桥接节点密钥>"
    }
  ]
}
```

跨主机时使用受控网络和终止 TLS 的反向代理，Hub 填 `wss://…/acp`，不要把明文 Bearer 端口暴露到公网。该节点具备 CLI 运行账户所拥有的权限，建议使用专用低权限账户，限定其工作区、工具和凭据。Hub 二选一审批仅匹配 Agent 声明的唯一 `allow_once` 或 `reject_once`；不会选择永久授权或替用户猜测多选项。

每个桥接实例一次只接受一个 Hub WebSocket，并为该连接启动一个 CLI；连接关闭、桥接退出或 CLI 失败后会清理，Hub 可按已有机制重连。POSIX 下按子进程组清理，Windows 下仅保证清理直接子进程。重连会启动新进程，原会话能否找回取决于 CLI 的持久化和 ACP 恢复能力。本入口不做 NAT 主动注册，也不替换 Mais 主 Agent。
