# Mais 主 Bot：原生 DSH Web

Mais 工作台仍管理节点、远程 Agent、任务和派单。已配置账号直接使用 Mais 原来的聊天面板，**不内嵌或跳转 DSH 页面**。Hub 以账号映射找到独立 DSH 上绑定的原会话：`/api/mais-bot/chat` 从 DSH 拉历史，`/api/mais-bot/chat/events` 转发 DSH `session/follow`，独立的 `/prompt` 和 `/cancel` 提交操作。接收端掉线不取消任务，回来后重新读同一条会话，不重发提示。Mais 不复制持久历史；未绑定账号显示未配置，探测失败不会切换到另一套主 Bot 接口。原生 DSH Web 独立入口仅作为单独入口保留。

## 隔离与路由

- 每个 Mais 账号使用独立 DSH 进程或容器、`DSH_HOME`、私有监听端口、工作区和进程登录凭证。实例不与其他账号或 `loom-dsh` 共用存储、工具凭证或工作区。监听端口不能被浏览器或其他租户直接访问。
- 稳定的 `/mais-dsh/<routeId>/` 不含 token，也不是授权凭证。Nginx 对每个 HTTP 请求和 WebSocket 握手发起 Hub 鉴权子请求。Hub 要求有效的 Mais 登录 Cookie，并把路由 ID 匹配到同一个账号及创建时间；错配拒绝，不会选择另一个实例。
- DSH 登录由 Hub 对私有实例完成，签发及后续转发使用相同公网 authority。Nginx 换成该实例的 Cookie 转发，不把 Mais Cookie 交给 DSH，也不向浏览器发送 DSH 的 Cookie 或服务端 token。已有连接绑定原账号；退出后重新请求或重连会被拒绝。共享设备仍应使用各自浏览器配置文件，避免遗留标签页及共享同源浏览器状态。
- 配置文件不保存秘密值。`tokenEnv` 与 `tokenFile` 只能选择一种；生产使用独立 DSH 启动器原子更新的 0600 `tokenFile`，Hub 在令牌轮换后自动更新反代 Cookie。不要沿用其他实例的 token。Nginx 鉴权密钥必须是单独的随机值，只在运维侧的私有 include 与 Hub 环境中配置。
- 同源子路径提供路由绑定，**不是浏览器代码隔离**。只在这些专用 DSH profile 中加载受信任的 Web bundle、禁用任意客户端包安装；租户如果需要执行互不信任的客户端代码，须改用独立 origin 并另行验证登录/隔离。不要将下方同源模板用于这种部署。

## 部署候选配置

在 Hub JSON 中加入以下结构；账号名字、时间、路由、会话 ID 与端口均是示例。至多一个账号可指向某个实例/会话/凭证；共享旧实例不能被分配给任何账号。

```json
{
  "nativeWeb": {
    "proxySecretEnv": "MAIS_NATIVE_PROXY_SECRET",
    "publicOrigin": "https://mais.example.com",
    "accounts": [
      {
        "username": "example-user",
        "userCreatedAt": "2026-12-04T00:00:00.000Z",
        "routeId": "opaque-fixture-id",
        "mainSessionId": "session-11111111-1111-4111-8111-111111111111",
        "origin": "http://172.18.0.1:3081",
        "tokenEnv": "MAIS_DSH_EXAMPLE_USER_TOKEN"
      }
    ]
  }
}
```

1. 建立独立账户运行环境（已验证协议版本：DSH `0.2.2-rc.2`）。运行 `dsh --profile web --host <私有监听地址> --port <独占端口> --no-open --trusted-host mais.example.com --public-url https://mais.example.com/mais-dsh/<routeId>/`。实际启动输出的 token 必须走受限渠道，不进入部署日志、聊天、URL 文档或 Git。
2. 定义切换前的数据边界：对 Hub 状态库和旧 DSH home 做一致备份，从 `coordinator_main` 找到该账号绑定的主会话；不复制其他账号的会话、全局 DSH 凭据或共享缓存。把该会话及其必要的附件资产迁入新实例，保留原会话 ID 和工作目录映射。不要在源会话仍有写入时做最终拷贝，不要用新建会话代替既有历史。新账号没有历史则事先在独立实例中创建主会话，再登记 ID。启用前用原生会话 API 验证历史、附件和身份一致性。Hub 启动时拒绝与其现有账号绑定冲突的 `mainSessionId`。
3. 把 [Mais 原生 UI bundle](../bundles/mais-native-ui/README.md) 只安装到专用 DSH profile；按该版本的 Plugin Manager 流程安装。它只添加侧栏入口，既不接管聊天也不发送消息。用户进原生 Web 后可点 **Mais Bot** 打开主会话，不强制覆盖当前选中的会话。
4. 用 [Nginx 模板](examples/nginx/mais-native-web.inc) 配置 `/mais-dsh/<routeId>/` 和鉴权子请求。原先的公网 `/mais-dsh/` 共享实例直连必须删除，不能作为 403、503 或其他错误的 fallback。上线前验证 Hub 的内部鉴权端点无法从公网直达（包括别名及重写路径）；普通用户不能经旧设置路由获得共享 token。供运维的共享 DSH 如需保留，使用受限的独立入口。
5. 主 Bot 的原生 DSH 工具：使用下文的三个已加入 Bot 工具，按账号安装到专用 preset；不要同时加载旧 `mais` MCP 条目。
6. 若启用了后台 connector、定时触发或预设业务工具，用候选账号分别回归。Hub 后台主会话使用同一账号的 `mainSessionId` 和实例；原生 Web 不经过旧的 Hub 聊天中转。不能将依赖旧聊天周期开启的工具当成已迁移，必须在候选原生 preset 上单独配置和核验。旧工作台的远程 Agent 管理保持原样。

## 主 Bot 的原生工具

在账号专用的 Mais Bot `agent.cordis.yml` 中添加 [原生工具插件配置](examples/mais-native-bot-preset/agent.cordis.yml)。插件复用 `@dsh-hub/dsh-plugin-acp/bot-tools`，必须设置 `mode: joined`，并把 Hub 为该账号配置的 `toolsTokenEnv` 对应值注入 DSH 进程环境（每账号使用不同令牌）。不把令牌写到 YAML、前端或日志，不全局启用插件。

从该 preset 移除 `serverName: mais` 的旧 `@deepseek-ai/dsh-mcp-client` 条目，保留其他 MCP 和主会话 ID、历史。仅重新加载该 preset（或按运维流程重启该账号自己的 DSH 实例），不新建主会话。在同一主会话的下一轮模型请求里检查下列工具已实际注入，且不再有 `mcp__mais__*`；安装配置存在并不证明当前会话已加载。旧 Hub MCP 接口留给未切换的客户端，不作为原生工具的回退。

| DSH 工具 | 行为 |
| --- | --- |
| `mais_list_bots` | 查看账号通过工作台加入的原会话，返回 `shareId`、名称、`online` 和 `canSend`。在线状态与发送权限相互独立。 |
| `mais_read_session` | 用 `shareId` 读取会话状态和近期纯文本；用 `shareId` 和 `requestId` 查询已有发送回执。 |
| `mais_send_message` | 仅在用户明确要求发送时，用 `shareId` 和 `text` 给原会话入队，不修改授权、不创建会话、不派单。`accepted` 不表示对方已收到或回复；结果不明时查询回执，不自动重发。 |

建议把上表的调用规则放到主 Bot 的现有提示词中，移除指向旧 Mais MCP 工具的指令。主 Bot 不使用 DSH 子 Agent 的同名 `send_message` 给已加入 Bot 发消息。以上工具通过 `/api/native-tools/bots` HTTP 路由使用原账号成员列表、授权与回执，不依赖 MCP 工具发现；首版不注册派单、任务板、计划或记忆工具。外部 Bot 原有 `shared` 模式保持不变。

## 主 Bot 默认模型

在 Mais 的主 Bot 右侧详情卡片选择「默认模型」，通过登录账号绑定的原生 DSH 保存到 `agent-default-model`。`GET/PUT /api/mais-bot/chat/default-model` 使用与原生聊天相同的账号绑定，保存请求仅接受 `provider` 和 `model`，Hub 从 DSH 原生模型目录确认写入结果。已明确选择模型的会话不变；未固定模型的会话继续遵循 DSH 的默认模型。旧模型接口已退役；Hub 不在账本中另存默认模型，远端 ACP 模型不受影响。

## 切换前验证

- 构建本次发布的 Hub、Web UI 和协议包；定向运行原生会话、模型配置、账号隔离和受影响的协调工具用例。
- 配好 `DSH_INSTALL_DIR` 与 `DSH_NODE_EXECUTABLE`，运行 `node scripts/test-native-web-runtime.mjs`。该脚本在随机本机端口启动两个合成测试实例，使用各自临时 home，不接触生产配置、模型凭证或会话。
- `nginx -t` 后，在非生产路由使用两个独立测试账号验收：两者分别能加载 HTML、静态与插件资源、HTTP RPC 和 WS；跨账号访问对方 URL、元数据、历史以及退出后重新握手必须失败。开发机 fixture 测试不能替代这一项。
- 在测试账号打开迁入的主会话，记录会话 ID、发送一条无敏感内容的消息，切后台或临时断网，恢复后在同一个 ID 上看到结果；刷新并用同账号重新打开，核验原有消息和新消息均可见且没有重发。检查中文/英文、窄屏、亮暗主题以及可用的附件。未完成这一步，不宣告生产历史恢复已验证。
- 不要覆盖已迁移历史来做回滚。回切前先阻止新的写入并保全已隔离实例与 Hub 状态；可回滚代码和入口，但新消息只能从当前原生实例安全迁回，不能简单把写流量指回旧历史副本。
