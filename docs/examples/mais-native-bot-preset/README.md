# 主 Mais Bot 的原生工具

把 [插件配置](agent.cordis.yml) 添加到主 Bot 的专用 DSH preset，保持 `mode: joined`，移除该 preset 的旧 `serverName: mais` MCP 条目。保留该 preset 的其他插件、主会话和历史。

Hub 使用已有的 `nativeWeb.accounts` 配置绑定工具账号。每项的 `username` 和 `userCreatedAt` 必须对应 Hub 中的同一账号，`toolsTokenEnv` 必须指向专用工具令牌的环境变量。把同一个令牌值注入 Hub 与该账号的 DSH 进程；不要放进仓库、浏览器或日志。不同账号不能复用工具令牌。

- `mais_list_bots`：列出该账号已授权的 Bot 和允许创建子 Bot 的服务器。`online` 表示节点在线，`canSend` 表示拥有发送权限；离线时即使有权限也不能发送。
- `create_bot`：先查重，再在已开启的服务器上创建有名称、角色标签和工作指令的团队助理。返回的 `shareId` 可用于派发任务，角色和指令会随每次派单传入同一个 DSH 会话。
- `mais_read_session`：用 `shareId` 读取原会话的用户正文和模型公开回复，不返回思考或工具记录。有 `nextBeforeSeq` 时，将它作为 `beforeSeq` 读取上一页，即使当前页正文为空。单独传 `shareId + requestId` 仍是查询发送回执。
- `mais_send_message`：仅在用户明确要求时，用 `shareId` 向原会话发送纯文本。`accepted` 表示已入队，不代表对方收到或回复；结果未确认时查询回执，不自动重发。

管理员在「我的 → 服务器管理」按服务器开启「子 Bot」，默认关闭。关闭后暂停该节点上这些助理的新派单，已加入的普通 Bot 仍使用原有授权。团队助理是目标服务器上的普通 DSH 会话，角色和任务会进入该会话历史，应选择获准处理团队内容的服务器。

会话工具使用 `/api/native-tools/bots`。外部 Bot 的 `shared` 模式沿用原授权。

待办工具 `mais_list_tasks`、`mais_create_task`、`mais_update_task` 使用 `/api/native-tools/tasks`，复用 `coordinator.stateFile` 的任务表，要求任务板已启用。App 用个人 Cookie 读取 `/api/mais-bot/todos`，并在当前主会话中处理回复及 Ask User。更新 Hub、原生 Bot 工具插件和专用 preset 的用户说明后，待办才能投入使用。
