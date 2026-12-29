# 主 Mais Bot 的原生工具

把 [插件配置](agent.cordis.yml) 添加到主 Bot 的专用 DSH preset，保持 `mode: joined`，移除该 preset 的旧 `serverName: mais` MCP 条目。保留该 preset 的其他插件、主会话和历史。

## 主会话轮换

将 [后台插件](../mais-main-session-rotation.mjs) 安装到运行主 Bot 的 DSH Web profile。每个主 Bot 加载一次，装在 profile 层。会话正常结束的轮数超过 20 且空闲满 1 分钟时，插件调用现用模型生成摘要。排队消息、待确认输入和活跃目标会推迟轮换。新会话沿用原工作区、Agent preset、模型选择和权限预设。使用自定义权限组合的会话继续保留当前绑定。摘要作为上下文随下一条消息交给新会话，旧会话保留在 DSH 的会话历史中。

```yaml
- insert:
    - id: mais-main-session-rotation
      name: /path/to/mais-main-session-rotation.mjs
      config:
        mainSessionId: session-11111111-1111-4111-8111-111111111111
        currentSessionFile: /var/lib/mais-state/current-session
```

`mainSessionId` 填现有主会话 ID。把 `currentSessionFile` 同时填入对应账号的 Hub `nativeWeb.accounts` 条目和同实例的飞书网关配置。三处指向同一个持久化文件，分别使用各自进程可见的绝对路径。预先创建文件所在目录并让 DSH 服务用户可写、Hub 服务用户可读取插件生成的私有文件。容器部署挂载目录，插件在首次轮换时创建文件并以原子替换更新它。原生 Mais 聊天客户端会在重新连接后读取新会话。

Hub 使用已有的 `nativeWeb.accounts` 配置绑定工具账号。每项的 `username` 和 `userCreatedAt` 必须对应 Hub 中的同一账号，`toolsTokenEnv` 必须指向专用工具令牌的环境变量。把同一个令牌值注入 Hub 与该账号的 DSH 进程；不要放进仓库、浏览器或日志。不同账号不能复用工具令牌。

- `mais_list_bots`：列出该账号已授权的 Bot 和允许创建子 Bot 的服务器。`online` 表示节点在线，`canSend` 表示拥有发送权限；离线时即使有权限也不能发送。
- `create_bot`：先查重，再在已开启的服务器上创建有名称、角色标签和工作指令的团队助理。返回的 `shareId` 可用于派发任务，角色和指令会随每次派单传入同一个 DSH 会话。
- `mais_read_session`：用 `shareId` 读取原会话的用户正文和模型公开回复，不返回思考或工具记录。有 `nextBeforeSeq` 时，将它作为 `beforeSeq` 读取上一页，即使当前页正文为空。单独传 `shareId + requestId` 仍是查询发送回执。
- `mais_send_message`：仅在用户明确要求时，用 `shareId` 向原会话发送纯文本。`accepted` 表示已入队，不代表对方收到或回复；结果未确认时查询回执，不自动重发。
- `mais_notify_acp_plugin_update`：仅限管理员账号的工具令牌调用，与管理后台「通知 ACP 插件更新」相同。遍历低于当前已发布安装包版本的 `dsh-plugin-acp` 节点，为每台待更新节点新建会话并排队更新提示词，返回 `targetVersion`、`notified`、`failed`、`upToDate`。返回 `started` 只表示更新提示已发出，不代表插件已更新完成。
- `mais_list_recent_bots`：列出当前账号「最近」栏的 Bot/会话（默认 8 条，`limit` 1–50），返回标题、最近消息摘要、`online` 与 `joined` 状态；已加入 Mais Bot 的项带 `shareId`，可直接用 `mais_read_session` 读取正文。
- `mais_group_call`：仅供「群聊」的主持会话在当前群回合内批量点名成员。参数为 `{ note?: string, calls: [{ memberId, question, quoteMessageIds? }] }`（`calls` 1–30 条，`question` 1–4000 字，`quoteMessageIds` 最多 10 条）；`memberId` 必须使用主持提示词中给出的群成员 ID，并遵守用户消息的结构化 `@` 范围。工具绑定 DSH 进程内会话身份（`x-mais-agent-session`）并提交给 Hub 整批原子校验：只有 Hub 接受（`ok: true`）后才结束当前主持回合（`concludeTurn`）；返回错误（如越出用户点名范围、`auto_followup_exhausted`）时可修正参数后在同一回合重试。群主持回合中不要直接调用 `mais_send_message` 或 `create_bot`（Hub 会以 `403 group_host_direct_send_forbidden` 拒绝），也不要点名未选中的成员。群聊消息体见 `POST /api/mais-bot/groups` 等个人 Cookie 接口，工具令牌不开放群聊管理接口。
- `mais_list_all_sessions`：列出所有在线节点的会话（默认按更新时间倒序、只含顶层会话，`limit` 默认 60、最大 200），支持可选 `serverId` 筛选单节点与 `includeSubagents` 包含子代理；返回 `total`/`returned`/`sessions` 及 `offlineServers`、`errors`。已加入项同样附带 `shareId`。

管理员在「我的 → 服务器管理」按服务器开启「子 Bot」，默认关闭。关闭后暂停该节点上这些助理的新派单，已加入的普通 Bot 仍使用原有授权。团队助理是目标服务器上的普通 DSH 会话，角色和任务会进入该会话历史，应选择获准处理团队内容的服务器。

会话工具使用 `/api/native-tools/bots`，最近 Bot 和全部节点会话列表分别使用 `/api/native-tools/recent-bots` 与 `/api/native-tools/all-sessions`（均校验当前账号绑定的工具令牌）。`mais_group_call` 使用 `/api/native-tools/group-call`，除工具令牌外还要求来自群主持会话的 DSH `agent.id` 与 Hub 当前记录的主持回合匹配。外部 Bot 的 `shared` 模式沿用原授权，不会获得列表工具或群聊点名工具。

待办工具 `mais_list_tasks`、`mais_create_task`、`mais_update_task` 使用 `/api/native-tools/tasks`，复用 `coordinator.stateFile` 的任务表，要求任务板已启用。App 用个人 Cookie 读取 `/api/mais-bot/todos`，并在当前主会话中处理回复及 Ask User。更新 Hub、原生 Bot 工具插件和专用 preset 的用户说明后，待办才能投入使用。
