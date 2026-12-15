# DSH Claude 模型选择与思考深度修复文档

> 来源：dsh-hub 仓库（github.com/zalsay/mais）中对 DeepSeek Harness (DSH) 的一系列修复提交。
> 适用版本：DSH `0.2.x`（含 `0.2.2-rc.2`）。
> 目的：记录"Claude / 多 provider 模型在 DSH 会话中的选择、显示与 reasoning effort 同步"这条链路上踩过的坑与对应修复模式，可复用于后续类似 ACP / native DSH 集成。

---

## 1. 问题域总览

DSH 的模型选择不是一个简单的"provider + model"二元组，而是一个**按会话投影（session projection）驱动**的状态机：

- 每个 session 有一个 `modelSelection` projection，形如 `{ next, lastUsed }`；
- `next` 表示"下一条消息将使用的模型"，`lastUsed` 表示"上一次实际使用的模型"；
- 会话级选择通过 `session/selectModel` RPC 下发，DSH 在后台把它持久化为新的默认模型；
- 默认模型存在 `agent-default-model` settings namespace 下；
- 每个模型还可能带 `reasoning.efforts`（思考深度档位，如 low/medium/high/xhigh/off/max），并有 `defaultEffort`。

在 Mais 这种"hub + web-ui + ACP plugin"架构里，模型信息要经过三层传递：

```
DSH sessionController.projections ──► dsh-plugin-acp v2-adapter ──► hub-server (node-connection / pure-acp-session)
        │                                                              │
        │                                                     HubDownlinkEvent (mux frame: session/projection)
        │                                                              ▼
        └──────────── web-ui hubStore / applyAcpSessionUpdate ◄── SessionModelsSnapshot
```

任何一层丢字段、读错字段、或用 `catalog.default` 兜底都会导致 UI 显示的模型与实际运行模型不一致 —— 这正是本仓库修复的核心 bug。

---

## 2. 涉及的关键提交

| Commit | 日期 | 标题 | 修复范围 |
|---|---|---|---|
| `f7a6d40` | 2026-12-03 | fix: make Mais ACP plugin compatible with DSH 0.2.2 | DSH 0.2.2 API 适配层（`apiProxy` → `sessionController`） |
| `1a37788` | 2026-12-09 | fix: connect Mais Bot model settings to native DSH | hub-server native-chat 路由 + web-ui 模型卡片 |
| `39986b2` | 2026-12-10 | fix(mais-bot): recover account-scoped native chat and model settings | 账号隔离的模型读写路由（default vs session） |
| `6e0abf9` | 2026-12-11 | fix: resolve per-session model projection, catalog reasoning efforts, and pure ACP model selection | **核心修复**：per-session 投影 + reasoning efforts 全链路 |
| `a8f53af` | 2026-12-11 | fix(web-ui): keep reasoning effort slider active while running | UI 滑块 disabled 状态修正 |
| `7213f39` | 2026-12-11 | feat(web-ui): add composer model selector for native main Bot | 主 Bot composer 模型选择器（依赖前面修复） |
| `dc23792` | 2026-12-14 | feat: add DSH-native ask-user support | （顺带触碰同一文件，非模型修复） |

---

## 3. 修复模式详解

### 3.1 Bug A：v2 adapter 用 `catalog.default` 兜底，丢失 per-session 选择

**文件**：`packages/dsh-plugin-acp/src/v2-adapter.ts`（commit `6e0abf9`）

DSH 0.2.x 的 `sessionController` 同时暴露 `modelCatalog()` 和 `projections()`。旧实现只用 `catalog.default` + `state.model` 推断当前模型，导致：

- 用户在某个 session 里切换了 Claude，其他 session 仍显示 catalog 默认；
- `reasoningEffort` 完全丢失。

**修复**：优先读 `projections().values.modelSelection`，按 `next → lastUsed → catalog.default` 的顺序兜底：

```ts
function extractProjectedModelSelection(value: unknown) {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const candidate = (record['next'] ?? record['lastUsed'] ?? record) as {
    provider?: unknown; model?: unknown; reasoningEffort?: unknown
  }
  if (typeof candidate?.provider !== 'string' || !candidate.provider
      || typeof candidate?.model !== 'string' || !candidate.model) {
    return undefined
  }
  return {
    provider: candidate.provider,
    model: candidate.model,
    ...(typeof candidate.reasoningEffort === 'string' && candidate.reasoningEffort
      ? { reasoningEffort: candidate.reasoningEffort } : {}),
  }
}

// sessions.models handler
const [catalog, st, proj] = await Promise.all([
  controller.modelCatalog(),
  controller.state({ sessionId }, sig).catch(() => undefined),
  controller.projections?.({ sessionId }, sig).catch(() => undefined),
])
const projected = extractProjectedModelSelection(proj?.values?.['modelSelection'])
const current = projected
  ?? (st?.['model'] as { provider: string; model: string; reasoningEffort?: string } | undefined)
  ?? catalog.default
return {
  routable: Array.isArray(catalog.routableProviders)
    ? catalog.routableProviders.length > 0 : true,
  current, groups: catalog.groups ?? [], failures: catalog.failures ?? [],
}
```

**可复用要点**：
- `projections()` 返回的是 `{ values: Record<string, unknown> }`，其中 `modelSelection` 的值本身又是 `{ next, lastUsed }` 结构 —— 要做两层解包；
- `state.model` 只是"运行中状态"，不等于"用户选择"；投影才是权威来源；
- `routable` 字段不能简单写 `true`，要看 `catalog.routableProviders` 是否非空。

---

### 3.2 Bug B：ACP `configOptions` 没有映射成 SessionModelsSnapshot

**文件**：`packages/hub-server/src/pure-acp-session.ts` + `packages/hub-server/src/node-connection.ts`（commit `6e0abf9`）

Pure ACP 节点（如 muse-agent-acp、Codex ACP）通过 `session/new`、`session/load`、`session/resume` 的响应拿到 `configOptions`，其中 `type: 'select'` 且 `category: 'model'` 的项就是模型选择器；`category: 'thought_level'`（或 id 为 `thought_level`/`reasoning_effort`/`reasoningEffort`）就是思考深度。

旧代码完全不解析这些选项，导致 joined bot 的模型下拉是空的。

**修复**：新增 `buildPureAcpModelsSnapshot()`，把 ACP configOptions 翻译成 DSH 的 `SessionModelsSnapshot` 形状：

```ts
// 选项查找：category 优先，id 兜底
const modelOpt = options.find(o => o.type === 'select' && o.category === 'model')
  ?? options.find(o => o.type === 'select' && o.id === 'model')
const thoughtOpt = options.find(o => o.type === 'select' && o.category === 'thought_level')
  ?? options.find(o => o.type === 'select'
      && ['thought_level', 'reasoning_effort', 'reasoningEffort'].includes(o.id))

// options 可能是分组结构 [{ group, name, options: [...] }] 或平铺 [...]，统一拍平
function flattenAcpSelectOptions(option) {
  if (!option || !Array.isArray(option.options)) return []
  return option.options.flatMap(item =>
    'options' in item && Array.isArray(item.options) ? item.options : [item])
}
```

并把 `config_option_update` 通知落到 store：

```ts
case 'config_option_update': {
  if (Array.isArray(update.configOptions)) {
    state.configOptions = [...update.configOptions]
  }
  break
}
```

**`session.models` / `session.selectModel` RPC**（`node-connection.ts`）：

- `session.models`：若本地没有 configOptions，先 `ensurePureAcpSessionLoaded()`（优先 resume，其次 loadSession，带 promise 去重），再返回 snapshot；没有则返回 `not-supported`。
- `session.selectModel`：校验 model 在 `flattenAcpSelectOptions(modelOpt)` 声明列表内 → `setSessionConfigOption` 改 model → 若带 `reasoningEffort` 且存在 thought 配置项则再改一次 → 重新生成 snapshot → 通过 `session/projection` mux frame 推送 `modelSelection` 更新。

**关键细节**：
- ACP agent 的模型 id 是不透明字符串，provider 维度用 configOption 的 `group` 字段表达（如 `anthropic`、`openai`）；没有分组时退化为单 group，id 用 `'acp'`，name 用 agent 名。
- `setSessionConfigOption` 是 ACP 标准方法 `session/set_config_option` 的封装；每次修改后 agent 会回 `config_option_update`，要 `recordConfigOptions` 同步本地缓存。
- 会话可能没跑过 prompt 就被查询模型 —— 必须支持按需 load/resume（`ensurePureAcpSessionLoaded` 用 `Map<sessionId, Promise>` 去重并发加载）。

---

### 3.3 Bug C：web-ui 不知道 per-model 的 reasoning efforts

**文件**：`packages/web-ui/src/types.ts`、`utils/reasoningEffort.ts`、`utils/acpNotification.ts`、`stores/hubStore.ts`（commit `6e0abf9` + `1a37788`）

`SessionModelsSnapshot` 原来只有 `{ id, name, description }`，没有 reasoning 信息，UI 只能硬编码 low/medium/high/xhigh 四档 —— 对 Claude 这种有 `off`/`max` 档位的模型完全错误。

**修复**：

1. 扩展类型：

```ts
// types.ts
models: ReadonlyArray<{
  id: string; name: string; description?: string
  reasoning?: {
    efforts: ReadonlyArray<{ id: string; name: string }>
    defaultEffort?: string
  }
}>
```

2. 新增 `resolveSessionModelEfforts(models)`：从 `models.groups[].models[]` 里找到当前 `current.provider + current.model` 对应的 entry，返回 `{ efforts, value, sliderAvailable }`；`efforts` 为空数组时 `sliderAvailable: false`（模型不支持思考深度）；无 `reasoning` 字段时回退到内置四档。

3. `applyAcpSessionUpdate` 处理 `config_option_update`：调 `parseAcpConfigOptionsToModels()`（与 hub-server 侧逻辑同构）把 ACP 原始 configOptions 转成 snapshot，更新 `session.models` 和 `session.modelLabel`。

4. `foldRawEventsToTimeline` 识别两种事件来源：
   - `model/selection` 事件（DSH 原生）；
   - `request/header` 事件里的 `header.config`（也是投影形状）。
   都过 `projectModelSelection()` 解包 `{next, lastUsed}`，再用 `mergeProjectedModels()` 把 `current` 合并进已有 snapshot（保留 groups）。

5. `hubStore.selectModel`：发送前先按目标模型的 `supportedEfforts` 校验/归一化 effort —— 不在列表里就回退到 `defaultEffort` 或第一个；efforts 为空数组则不带 effort 字段。收到响应后优先用 `res.models`（服务端返回的权威 snapshot），没有再用本地合并结果。

---

### 3.4 Bug D：native-chat 的 default vs session 模型写混在一起

**文件**：`packages/hub-server/src/native-chat.ts`（commit `1a37788` + `39986b2`）

最初只有 `PUT /api/mais-bot/chat/default-model`，直接写 `agent-default-model` settings namespace —— 这只改"默认"，不改当前会话；而且没有 effort 校验。

**修复**：抽出 `putModel(scope: 'default' | 'session')` 工厂，注册两个路由：

- `PUT .../default-model`：校验 catalog 中存在该 provider/model → 校验 `reasoningEffort ∈ entry.reasoning.efforts` → `settings/describe` 拿 namespace revision → `settings/replace` 写 `{ provider, model, reasoningEffort }` → 再读 `modelDetails` 确认。
- `PUT .../session-model`：走 `session/selectModel` RPC（DSH 会异步把它持久化为新默认），然后**只确认 session projection**（`modelSelection.next`），不确认 default —— 因为 DSH 的默认值更新是异步的。

`modelDetails()` 聚合三路数据：

```ts
const [models, projections] = await Promise.all([
  client.call('session/modelCatalog'),
  client.call('session/projections', { sessionId }),
])
// current 来自 projections.values.modelSelection.next；
// models 列表 flatMap 自 catalog.groups，每项带 label = `${group.name} / ${model.name}` 和 reasoning.efforts
```

**可复用要点**：
- "当前会话模型"和"默认模型"是两个不同的写路径，UI 上也要分开（commit `1a37788` 把 `MaisBotDefaultModelCard` 改成两行：当前会话模型 / 默认模型）；
- 写完必须**读回确认**（projection 或 settings），失败返回 503 `*_unconfirmed`，因为写可能已提交但响应中断；
- `reasoningEffort: null`（zod `.nullable().optional()`）表示"清除 effort，跟随模型默认"。

---

### 3.5 Bug E：reasoning effort 滑块在运行中被禁用 + disabled 样式泄漏

**文件**：`packages/web-ui/src/components/{DshComposer,BotWorkspaceView,ReasoningEffortSlider}.vue`（commit `a8f53af`）

`isCurrentRunning` / `running` 被传进 `:disabled`，导致会话运行时连思考深度都不能调（其实 DSH 允许运行中切换，会影响下一轮）。同时 `.re-card--disabled { opacity: 0.55 }` 作用在整个 card 上，把 label、effort 文字都变淡了。

**修复**：
- disabled 只看 `modelOptions.length === 0`（没有模型可选才禁用）；
- CSS 选择器收窄到 `.re-track`、`.re-level`、`.re-head--inline`，不再整卡淡化。

---

## 4. 完整数据流（修复后）

```
用户在 web-ui 选 "Claude Sonnet 4.6 / high"
  │
  ├─ joined ACP bot:  hubStore.selectModel
  │     → validate effort ∈ targetEntry.reasoning.efforts
  │     → client.callRpc('session.selectModel', { provider:'sub-claude', model:'claude-sonnet-4-6', reasoningEffort:'high' })
  │     → hub-server node-connection 翻译成 ACP session/set_config_option (两次: model + thought_level)
  │     → agent 回 config_option_update → recordConfigOptions → buildPureAcpModelsSnapshot
  │     → emit session/projection { key:'modelSelection', value:{ next: snapshot.current } }
  │     → web-ui applyAcpSessionUpdate / hubStore 更新 models.current + modelLabel
  │
  └─ native main bot: store.nativeChat.updateModel('session-model', {...})
        → PUT /api/mais-bot/chat/session-model
        → native-chat.ts: catalog 校验 → session/selectModel RPC → 读回 projections 确认
        → 返回 modelDetails → store.nativeChat.modelDetails 更新 → composer/details card 同步
```

---

## 5. 复用检查清单

在新的 DSH 集成（新 ACP agent、新 hub 前端、或升级 DSH 版本）中，遇到"模型显示不对 / Claude 不出现 / 思考深度不对"时按此排查：

- [ ] `sessionController.projections` 是否被读取？`modelSelection` 是 `{next, lastUsed}` 两层结构，是否都解包了？
- [ ] `sessions.models` 返回里 `current` 是否来自 projection 而非 `catalog.default`？
- [ ] `routableProviders` 是否映射到 `routable` 字段？
- [ ] ACP agent 的 `configOptions`（new/load/resume 响应 + `config_option_update` 通知）是否被解析为 `SessionModelsSnapshot`？
- [ ] `category === 'model'` 与 `category === 'thought_level'` 的查找是否做了 id 兜底（`reasoning_effort`/`reasoningEffort`）？
- [ ] 分组 options 是否拍平？无分组时 provider id 用什么占位？
- [ ] `session.selectModel` 是否同时处理 model 和 reasoningEffort 两个 config option？切换后是否推送 `session/projection`？
- [ ] 历史会话首次查模型时是否触发 `loadSession`/`resumeSession`？并发是否去重？
- [ ] 前端 `SessionModelsSnapshot.models[].reasoning.efforts` 是否被 UI 使用，而不是硬编码四档？
- [ ] `selectModel` 前是否按目标模型的 efforts 校验/归一化 reasoningEffort？
- [ ] 写操作（default-model / session-model）是否读回确认？503 unconfirmed 分支是否存在？
- [ ] `reasoningEffort: null` 是否被解释为"跟随默认"？
- [ ] UI disabled 是否只看"无模型可选"，而不是"会话运行中"？

---

## 6. 相关文件索引

| 层 | 文件 |
|---|---|
| ACP plugin 适配 | `packages/dsh-plugin-acp/src/v2-adapter.ts`、`adapter-selection.ts` |
| Hub ↔ ACP 桥 | `packages/hub-server/src/node-connection.ts`、`pure-acp-session.ts` |
| Native DSH 客户端 | `packages/hub-server/src/dsh-native-client.ts`、`native-chat.ts`、`dsh-native-main.ts` |
| Web UI 状态 | `packages/web-ui/src/stores/hubStore.ts`、`maisNativeChat.ts`、`utils/acpNotification.ts`、`utils/reasoningEffort.ts`、`types.ts` |
| Web UI 组件 | `components/DshComposer.vue`、`BotWorkspaceView.vue`、`StudioSelect.vue`、`ReasoningEffortSlider.vue`、`MaisBotDefaultModelCard.vue` |
| 测试 | `packages/hub-server/tests/pure-acp-session.spec.ts`、`native-chat.spec.ts`；`packages/dsh-plugin-acp/tests/adapter-selection.spec.ts`；`packages/web-ui/tests/{bot-workspace,acp-notification,mais-bot-default-model-card,mais-native-web}.spec.ts` |

查看某提交的完整 diff：`git show <commit>`；本仓库 remote：`git@github.com:zalsay/mais.git`。
