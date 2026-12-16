# Mais iOS 原生 App 实施计划

> 2026-12-16 · MVP 已实现于 [iOS 工程](../../../packages/ios-app/README.md)。本地 Release 编译与协议冒烟通过。已登记 iPhone 上的 EAS 安装、冷启动及登录态业务验收待完成。

**交付目标**　用 Expo EAS 把 Mais 安装到指定 iPhone。用户从桌面独立图标启动，登录后能与主 Bot 对话，也能打开已有节点会话、查看实时回复和处理待确认事项。

**已确认的架构**　Expo 只保留启动原生视图所需的最小入口。所有页面、导航、网络和业务状态均由 Swift 实现。使用 EAS 内部分发，无 WebView，运行时无需 Expo Go 或本地开发服务器。

**技术栈**　Expo、Expo Modules API、EAS Build、SwiftUI、URLSession、Codable、Keychain。

**需求依据**　本轮确认的安装方式和语言边界、[现有移动端入口](../../../packages/web-ui/src/App.vue)、[Hub 协议](../../protocol.md)及下列服务端实现。核对基线为 `main` 的 `52f82f6` 加当时工作区，未把本地鉴权改动视为已上线能力。

## 1. 范围与交付顺序

建议以 iPhone、已有个人账号、一个指定的 HTTPS Hub 为首版范围。先交付可安装的最小 App，再分两次交付可实际使用的聊天功能。以下范围和人日为建议，按一名熟悉 Swift 和 Expo 的开发者估算。

| 阶段 | 用户能实际验收的结果 | 人日 |
| --- | --- | ---: |
| M0 首次侧载 | 指定 iPhone 安装 Mais，关闭 Metro、拔掉数据线后冷启动 SwiftUI 首页 | 2–3 |
| M1 个人账号 | 登录、重启恢复、退出、切换账号，能识别主 Bot 是否已分配 | 2–3 |
| M2 主 Bot | 阅读历史、连续两轮文本对话、查看流式回复、停止生成 | 4–6 |
| M3 工作台 | 按节点打开已有会话、查看历史、收发消息和停止生成 | 4–6 |
| M4 交互卡片 | 主 Bot 和节点会话分别完成审批与提问，正确处理已失效请求 | 3–5 |
| M5 首版交付 | 在已登记的 iPhone 上覆盖安装，验证本次变更并记录人工反馈 | 1–2 |

**第一个日用候选版**在 M2 后提供，累计约 8–12 人日，只覆盖无需审批的普通主 Bot 对话。**完整 MVP** 到 M5 约 16–25 人日。估算包含两条聊天协议和真机安装验证，不含账号开通、Apple 设备处理等待、服务端缺口和后续功能。M0 和 M2 结束后按实测修订估算。

### 全局约束

- 只开发 iOS 客户端。首版复用现有 Hub，不修改 Web、Hub 或 DSH 插件。遇到协议缺口，先列出现象、影响和最小变更，获得授权后再扩展。
- 复用现有 Mais 图标、色彩与移动端信息结构。页面用 SwiftUI 原生控件，不装载 Web 静态产物，也不在 TypeScript 里复制业务状态。
- 每次只验证该次构建改动覆盖的功能。每个阶段记录构建结果、定向检查和真机人工反馈，三者分别标记。禁止全量回归。

## 2. 用户打开 App 后看到什么

沿用 [Web 移动端底栏](../../../packages/web-ui/src/components/MobileBottomNav.vue) 的顺序，登录后默认进入「对话」。只有工作台有多个节点和会话，主 Bot 始终使用当前账号已绑定的主会话。

| 入口 | 首版行为 | 人工验收重点 |
| --- | --- | --- |
| 登录 | 显示目标 Hub、账号和密码。已有有效会话直接进入主界面 | 密码错误保留账号，网络失败显示重试，过期才要求重新登录 |
| 对话 | 主 Bot 消息列表、滚到顶部加载历史、文本输入、停止、待处理卡片 | 流式回答只更新一条气泡。用户在读旧消息时不强制滚到底部 |
| 工作台 | 展开节点 → 选择会话 → 进入会话详情。返回时保留节点展开状态 | 显示在线、离线、运行中、待处理。空列表与加载失败有不同提示 |
| 我的 | 当前用户、Hub 地址、版本与构建号、退出登录 | 退出后返回登录页，旧会话、草稿和待处理卡片全部清空 |

聊天页共用消息气泡、基础 Markdown、代码复制、输入栏和交互卡片。输入框跟随键盘并避开底部安全区。首版只发文字，运行中只提供停止操作，避免误入排队或插话模式。

## 3. 工程边界

现有 [pnpm 工作区](../../../pnpm-workspace.yaml) 已覆盖 `packages/*`。拟新建 `packages/ios-app/`，下表均为计划路径。业务源码保留在本地 Expo 模块中，重新生成 iOS 工程时无需手动恢复。

| 相对路径 | 职责 |
| --- | --- |
| `package.json`、`app.json`、`eas.json`、`assets/icon.png` | Expo 依赖、Mais 名称和图标、iOS 标识、构建配置 |
| `App.tsx` | 仅挂载一个全屏 `MaisNative` 原生视图，不接收账号、消息或令牌 |
| `modules/mais-native/expo-module.config.json`、`modules/mais-native/ios/MaisNative.podspec` | 注册 iOS 本地模块，包含下列 Swift 源码 |
| `modules/mais-native/ios/MaisNativeModule.swift`、`MaisNativeView.swift` | 导出原生视图，用 `UIHostingController` 承载 SwiftUI 根视图，管理挂载和释放 |
| `modules/mais-native/ios/App/RootView.swift` | 账号状态、三个标签页、导航和前后台切换 |
| `modules/mais-native/ios/Account/` | `LoginView.swift`、`AccountView.swift`、`AuthSession.swift` 管理登录与退出 |
| `modules/mais-native/ios/Hub/HubClient.swift` | 统一生成 HTTP、WebSocket 请求，维护同一账号的网络会话 |
| `modules/mais-native/ios/MainBot/` | `MainBotClient.swift`、`MainBotView.swift` 处理主会话历史、NDJSON 和主 Bot 操作 |
| `modules/mais-native/ios/Workspace/` | `WorkspaceView.swift`、`NodeSessionClient.swift`、`HubEvents.swift` 处理节点、RPC 和 WebSocket |
| `modules/mais-native/ios/Chat/` | `ChatView.swift`、`InteractionCard.swift` 呈现消息与选项，提交给发起请求的会话 |

入口示意如下。Swift 侧用 `Name("MaisNative")` 和 `View(MaisNativeView.self)` 对应注册。原生视图随父控制器挂载和移除，重复进入前台不能产生第二份 SwiftUI 根状态。参见 [Expo 本地模块](https://docs.expo.dev/modules/get-started/) 与 [原生视图 API](https://docs.expo.dev/modules/module-api/#view)。

```tsx
import { requireNativeView } from 'expo'
import type { ViewProps } from 'react-native'

const MaisNative = requireNativeView<ViewProps>('MaisNative')

export default function App() {
  return <MaisNative style={{ flex: 1 }} />
}
```

## 4. M0 先证明能独立安装

- [ ] 从仓库根目录用 [Expo 空白模板](https://docs.expo.dev/more/create-expo/) 初始化，沿用 pnpm 和根锁文件。创建本地模块时指定 `mais-native`，只注册 iOS 视图，不引入第二套路由。

```sh
pnpm create expo-app packages/ios-app --template blank-typescript --no-install
pnpm --filter ./packages/ios-app install
cd packages/ios-app
pnpm create expo-module --local
```

- [ ] 用 [Mais 图标源文件](../../../packages/web-ui/public/mais-icon.svg) 准备 App 图标。SwiftUI 首页展示 Mais 和一个可点击的原生控件，用 `pnpm exec expo run:ios` 在模拟器确认原生模块已加载、可交互且布局正确。
- [ ] 确认 Expo 项目归属、付费 Apple Developer 团队、可用的 Bundle ID 和第一台测试 iPhone。Bundle ID 与 Hub 地址都不直接沿用示例值。
- [ ] 按 [Expo 的 monorepo 构建说明](https://docs.expo.dev/build-reference/build-with-monorepos/) 在 App 目录配置 EAS。使用独立预览包，配置如下。

```json
{
  "build": {
    "preview": {
      "distribution": "internal",
      "developmentClient": false,
      "ios": { "simulator": false }
    }
  }
}
```

下列命令在 `packages/ios-app` 下分步执行。首次绑定项目后保留上面的 `preview` 配置。若使用按需运行的 CLI，先记录选定版本，再在本阶段保持一致。

```sh
pnpm dlx eas-cli login
pnpm dlx eas-cli init
pnpm dlx eas-cli build:configure --platform ios
pnpm dlx eas-cli device:create
pnpm dlx eas-cli device:list
pnpm dlx eas-cli build:inspect --platform ios --profile preview --stage archive --output "$(mktemp -d)/archive"
```

- [ ] 第一台 iPhone 扫描**设备登记码**完成 UDID 登记。检查上一步本地归档，只保留 App 与构建所需的工作区文件。按需在仓库根目录配置 `.easignore`，继承现有忽略规则并排除无关服务源码、数据、密钥和其他工作区改动。重新检查归档后再上传。[归档检查说明](https://docs.expo.dev/build-reference/easignore/)
- [ ] 执行 `pnpm dlx eas-cli build --platform ios --profile preview`，在交互签名时选中目标设备。构建成功后在该 iPhone 打开**构建安装链接**，安装签名的 `.ipa`。按设备提示启用[开发者模式](https://docs.expo.dev/guides/ios-developer-mode/)。
- [ ] 停止 Metro，拔掉数据线，强退再点 Mais 图标。能看到并操作 SwiftUI 首页，且不出现 Expo 启动器或开发服务器选择页，才算首次侧载通过。联网访问 Hub 属于下一阶段。

采用 [EAS Internal Distribution](https://docs.expo.dev/build/internal-distribution/) 和 [Apple Ad Hoc 描述文件](https://developer.apple.com/help/account/provisioning-profiles/create-an-ad-hoc-provisioning-profile/)。默认情况下持有链接的人都能访问构建页面，只有签名覆盖的设备才能安装。新增设备可登记后通过 `eas build:resign` 重签现有包，Swift 代码变更需要重新构建。首版不走 TestFlight 或 App Store。

## 5. M1–M4 接入现有业务

### M1 账号与连接

依据 [Hub 登录和账号绑定](../../../packages/hub-server/src/app.ts) 与 [主 Bot 路由](../../../packages/hub-server/src/native-chat.ts)。主 Bot 通过 `dsh_hub_session` Cookie 识别账号，单独使用 Bearer 无法访问。首版用同一份个人登录会话访问两条链路。

- [ ] 在 Swift 保存指定的 HTTPS Hub 基址，保留部署子路径。例如基址含 `/dsh-hub/` 时，登录路径为 `/dsh-hub/api/auth/login`，节点事件路径为同主机的 `wss://…/dsh-hub/api/events`。
- [ ] 调用 `GET /api/auth/status`，按返回的 `user` 判断是否登录。通过 `POST /api/auth/login` 登录，使用服务端下发的会话 Cookie。用 Keychain 仅保存恢复所需的会话信息，按 Hub 基址隔离，不保存密码。冷启动恢复后重新查状态。
- [ ] 访问 `GET /api/mais-bot/chat` 验证绑定。收到 `404 native_chat_unassigned` 时只在「对话」显示“当前账号未分配主 Bot”，继续允许访问工作台。收到 `503` 提示服务暂不可用。`/api/mais-bot/native-web` 返回网页入口，App 不加载该网页。
- [ ] 退出调用 `POST /api/auth/logout`，收回本地会话、取消旧连接并清空页面状态。已登录接口返回 401 时结束当前登录。断网保留登录信息。
- [ ] **验收**　用测试账号 A 登录后重启，确认能访问其主 Bot。退出切到 B，确认旧消息和迟到事件不会进入 B 的页面。再用未分配主 Bot 的账号验证工作台可进入。

### M2 主 Bot 对话

依据 [主 Bot 请求与事件定义](../../../packages/web-ui/src/api/maisNativeChat.ts)、[消息合并逻辑](../../../packages/web-ui/src/stores/maisNativeChat.ts) 和 [Hub 路由用例](../../../packages/hub-server/tests/native-chat.spec.ts)。下表路径相对 `/api/mais-bot/chat`。

| 动作 | 请求 | 客户端处理 |
| --- | --- | --- |
| 读取历史 | `GET`，翻页带 `beforeSeq` | 按 `hasMore` 和 `earliestSeq` 翻页，按 `seq` 合并排序，保留阅读位置 |
| 实时回复 | `GET /events`，类型为 `application/x-ndjson` | 用 `URLSession.bytes(for:)` 按行读取。处理 `snapshot`、`transient`、`message`、`state` 和交互事件 |
| 发送文字 | `POST /prompt`，例如 `{"requestId":"demo-001","text":"你好","mode":"queue"}` | 实际每次生成独立 ID。202 仅代表已受理，按 `requestId` 对齐发送状态，等待事件确认结果 |
| 停止 | `POST /cancel`，请求体 `{}` | 显示“正在停止”，收到运行状态结束后恢复输入 |

- [ ] 将 `transient` 作为一条不断替换的临时回复，正式助手消息到达时移除。晚到的历史页不能覆盖更新的运行状态或待处理卡片。
- [ ] 进入后台允许连接中断，回前台只恢复一条主 Bot 事件流并重新核对快照。发送结果不明时提示“请先查看会话”，不自动重发。M4 前遇到待确认事件要明确提示用户去现有 Web 端处理。
- [ ] **验收**　真机连续对话两轮，验证上下文延续。上翻一页，停止一次生成，生成中断网再恢复，确认没有重复消息、重复发送或新建主会话。

### M3 工作台与节点会话

依据 [节点请求](../../../packages/web-ui/src/api/hubClient.ts)、[会话状态](../../../packages/web-ui/src/stores/hubStore.ts)、[可见性规则](../../../packages/web-ui/src/utils/sessionGroups.ts) 和 [下行事件类型](../../../packages/protocol/src/types.ts)。

- [ ] 进入工作台调用 `GET /api/nodes`。展开某节点才请求 `GET /api/sessions?serverId=…`，区分 `items` 与 `errors`。隐藏 `origin == "subagent"` 或带 `parentSessionId` 的内部会话。
- [ ] 使用 `(serverId, sessionId)` 定位会话。向 `POST /api/nodes/:serverId/rpc` 发送 `{"method":"session.history","payload":{"sessionId":"s1","maxMessages":50}}`，翻页添加 `beforeSeq`。读取 `result.ok`，成功后再处理 `result.value.events`。
- [ ] 同一路径调用 `session.prompt` 和 `session.cancel`。文字放在 `payload.content` 的 `{ "type": "text", "text": "你好" }` 数组项。处理离线、会话忙和 RPC 业务失败。
- [ ] 用 `URLSessionWebSocketTask` 连接 `/api/events`，按 `hub`、`host`、`mux` 和 `acp` 分发。主 Bot 的 NDJSON 解析器不参与此流程。重连后重新查询当前会话历史，按事件序号合并，不能假设 WebSocket 自动回放。
- [ ] **验收**　展开节点 A 时不加载 B。在两个节点间快速切换同名会话，确认历史、增量和停止动作指向原会话。节点离线后其他节点仍能使用。

### M4 审批与提问

共用卡片外观，分别按来源提交。完整请求结构以 [主 Bot 应答路由](../../../packages/hub-server/src/native-chat.ts) 和 [节点应答实现](../../../packages/web-ui/src/stores/hubStore.ts) 为准。

| 来源 | 提交端点 | 标识与内容 |
| --- | --- | --- |
| 主 Bot | `POST /api/mais-bot/chat/respond` | `eventId + kind`。审批带 `outcome`，提问带 `answers` 和已有的 `callId` |
| 节点会话 | `POST /api/nodes/:serverId/respond` | `rpcId + kind + payload`。审批携带 `sessionId/approvalId/outcome`，提问携带 `sessionId/answer.answers` 和已有的 `callId` |

- [ ] 审批提供“仅允许一次”和“拒绝”，分别对应 `allowed-once`、`rejected`。提问支持单选、多选和自填。已续接的节点问题仅在节点声明 `hasTypertGateway` 且有 `callId` 时，经现有 `/typert` 的 `userQuestions/answer` 提交。
- [ ] 提交中禁用重复点击。按对应回执或已解决事件更新卡片。主 Bot 返回 `409 pending_interaction_not_found` 时刷新当前状态，不重复提交。
- [ ] **验收**　两种来源各处理一条审批和一组提问。另一端先处理同一请求后，iPhone 不再显示可操作的旧卡片。切换页面后不得把回答送到新会话。

## 6. M5 交付与后续范围

- [ ] 根据本次实际改动选取上方对应的检查项。用相同 Bundle ID 和新构建号生成 EAS 预览包，在已登记设备上验证覆盖安装与独立冷启动。记录设备型号、系统版本、构建号、验证项、实际现象和遗留问题，不记录凭据。
- [ ] 向指定测试者交付安装链接、变更清单和本轮需反馈的操作。分别标记“构建成功”“安装成功”“业务验收通过”，仅在获取相应证据后勾选。

| 候选阶段 | 按人工反馈选择的范围 |
| --- | --- |
| P1 聊天体验 | 查看图片和附件、队列编辑与插话、目标、模型和思考强度、已加入 Bot、创建会话。主 Bot 当前发送接口仅收文字，上传附件需先评估服务端支持 |
| P2 管理与协作 | 节点管理、授权与分享、账号管理、任务看板、定时任务、用量与外观 |
| 单独立项 | APNs 推送、兼容旧协调器主聊天、iPad 专项布局、TestFlight 或商店发布 |

**实施前需落实的外部条件**　首次侧载需要明确 Expo 项目、Apple 团队、Bundle ID 和测试设备。首次业务联调需要可从 iPhone 访问的 Hub 完整基址、已绑定主 Bot 的测试账号和至少一个可用节点。当前仅完成源码与文档核对，尚未验证上述环境。
