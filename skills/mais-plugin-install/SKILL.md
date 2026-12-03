---
name: mais-plugin-install
description: 指导 DeepSeek Harness (dsh) 从 Mais 服务器下载并安装 @dsh-hub/dsh-plugin-acp (0.0.2) 插件、配置接入凭证并验证连接。当用户要求在 dsh 中安装 Mais 插件、接入 Mais 平台或配置远程控制插件时使用。
whenToUse: 当用户说“安装 Mais 插件”、“接入 Mais”、“安装 dsh-plugin-acp”或询问如何在 dsh 上安装并配置连接插件时触发。
version: "0.0.2"
---

# 安装并配置 Mais 插件（`@dsh-hub/dsh-plugin-acp` v0.0.2）

本技能用于引导 `dsh`（DeepSeek Harness）从 **Mais** 服务端安装 `@dsh-hub/dsh-plugin-acp`（版本 `0.0.2`），并完成反向隧道授信接入配置。

---

## 一、确认安装目标

- **插件包名**：`@dsh-hub/dsh-plugin-acp`
- **插件版本**：`0.0.2`
- **独立安装包地址**：
  `https://pie.meetlife.com.cn/dsh-hub/plugins/dsh-plugin-acp-0.0.2.tgz`
- **默认目标 Profile**：`web`（若用户指定了其他 profile，例如 `copis` 或自定义名称，请将下文命令中的 `web` 替换为对应 profile 名）。

> 说明：该 `.tgz` 为自包含独立安装包（已内嵌协议层依赖），无需访问私有 monorepo 或配置 npm 私有源即可直接安装。

---

## 二、执行安装

### 方式 1：通过 Shell 执行 `dsh plugin` 命令（推荐）

确认当前使用的 `dsh` 可执行文件及目标 profile 后运行：

```sh
dsh plugin --profile web add https://pie.meetlife.com.cn/dsh-hub/plugins/dsh-plugin-acp-0.0.2.tgz
```

> 若当前机器处于无外网直连或需先下载再安装，可先下载到本地再安装绝对路径：
> ```sh
> curl -fsSL -o /tmp/dsh-plugin-acp-0.0.2.tgz https://pie.meetlife.com.cn/dsh-hub/plugins/dsh-plugin-acp-0.0.2.tgz
> dsh plugin --profile web add /tmp/dsh-plugin-acp-0.0.2.tgz
> ```

### 方式 2：若会话启用了内置 `pluginManager` 工具

调用插件安装工具时，将包标识直接设为：
`https://pie.meetlife.com.cn/dsh-hub/plugins/dsh-plugin-acp-0.0.2.tgz`

### 安装后校验

运行配置预检命令，确认组合树中包含 `acp-node`（`@dsh-hub/dsh-plugin-acp`）：

```sh
dsh --profile web --dump-config | grep -A 6 "acp-node"
```

也可以查看 `$DSH_HOME/profiles/web/package.json`（默认 `~/.dsh/profiles/web/package.json`），确认：
- `dependencies["@dsh-hub/dsh-plugin-acp"]` 已写入；
- `dsh.profile.bundles` 中已加入 `"@dsh-hub/dsh-plugin-acp"`。

---

## 三、配置插件参数（不要使用环境变量）

插件安装后需配置两个核心字段（`nodeId` 与显示名称均由 Mais 服务端在注册时自动签发，无需、也不应手动伪造 `nodeId`）：

1. **在 DSH 0.2.2 插件详情页配置（推荐）**
   - 打开「插件 → `@dsh-hub/dsh-plugin-acp` → Mais 连接配置」，填写：
     - **Mais 服务地址**（`hubUrl`）：`https://pie.meetlife.com.cn/dsh-hub`
     - **API Key**（`apiKey`）：在 Mais 顶部「接入服务器 → 签发凭证接入 → 新建节点凭证」生成的 `dshk_...` 密钥
   - 点击「保存配置」后，运行中的 Mais 插件会尝试连接，无需再重启 DSH。已有密钥只显示为已配置；清空服务地址可断开反向连接。反向接入不需要启用正向监听，`mountOnWebServer` 保持默认的 `false`。
2. **或写入 Profile 配置层 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`**

```yaml
- id: acp-node
  config:
    hubUrl: https://pie.meetlife.com.cn/dsh-hub
    apiKey: "<从 Mais 签发的 dshk_... API Key>"
    mountOnWebServer: false
```

> 安全提醒：不要把明文 `apiKey` 打印在日志或公开输出中；若用户尚未提供 `apiKey`，提示用户先在 `https://pie.meetlife.com.cn/dsh-hub/` 点击「接入服务器」创建并复制 `apiKey`。

---

## 四、重启与连通性验证

1. 若当前 `dsh` 正在运行且需要生效新安装/升级的插件，重启 `dsh --profile <profile>`（如 `dsh --profile web --no-open`）。
2. 检查 Mais 网关就绪状态或查看 `dsh` 日志确认注册成功：

```sh
curl -sS https://pie.meetlife.com.cn/dsh-hub/readyz
```

- 预期输出中 `onlineCount` 增加，且 `dsh` 日志中出现：
  `dsh-plugin-acp registered with Mais; server issued nodeId=node_..., trustId=trust_...`
- 随后即可在 `https://pie.meetlife.com.cn/dsh-hub/` 查看该服务器及对应会话。

---

## 五、常见排查

- **提示 `incompatible-version`**：检查 `dsh --version` 是否满足插件 `engines.dsh`（`>=0.1.0-0 <0.3.0`）。若用户在更低或更高测试版本下明确确认风险并要求继续，再按 CLI 提示执行 `allow-version` 豁免。
- **提示 `untrusted_connection` / `401`**：检查 `apiKey` 是否在 Mais 中已被撤销，或重新使用有效 `apiKey` 触发注册。
- **如何卸载或升级**：
  - 升级：重新执行 `dsh plugin --profile <profile> add https://pie.meetlife.com.cn/dsh-hub/plugins/dsh-plugin-acp-<version>.tgz`
  - 移除：`dsh plugin --profile <profile> remove @dsh-hub/dsh-plugin-acp`
