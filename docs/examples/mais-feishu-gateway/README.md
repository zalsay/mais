# Mais 飞书私聊网关

运行 `npm ci` 安装依赖。生产配置使用现有的飞书凭据、配对状态目录和主会话 ID。在 [插件配置示例](cordis.patch.yml) 中，`hubUrl` 指向 Mais 站点，`tokenFile` 指向与主 Bot 同账号的独立 Mais 工具令牌文件。

在飞书自建应用中创建一个名为「切换 Bot」的事件型菜单项，事件标识填 `switch_bot`。保持长连接接收方式，添加事件 `application.bot.menu_v6` 和回调 `card.action.trigger`，然后发布版本。

飞书菜单显示当前 Mais 账号已加入的会话和主 Bot，并标记离线或只读会话。选择在线且可写的 Bot 后，普通文本进入其原会话，`/status` 显示当前对象。Bot 名称使用 Mais 里的显示名称。发送和回复回执按各次请求关联。

定向验证命令为 `node --test mais-main.test.mjs ask-bridge.test.mjs`。
