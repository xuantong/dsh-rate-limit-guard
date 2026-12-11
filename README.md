# dsh-rate-limit-guard

给模型接口的**限流**（429 / `QUOTA` / `RATE_LIMIT`）套一层可选择的处理策略：等多久、等几次、要不要先压缩上下文。你只选一个策略名，参数由预设给。

## 它解决什么

DSH 把限流报成两种完全不同的 code：

| 上游 | DSH 分类 | 默认行为 |
|---|---|---|
| 429 + `insufficient_quota` / `Allocated quota exceeded`（百炼 Token Plan） | 终态 `QUOTA` | `dsh-llm-retry` 不接管 → 回合直接结束，界面显示「额度已用尽」 |
| 429 + 普通限速措辞 | `RATE_LIMIT` | `dsh-llm-retry` 短退避重试 5 次（500ms 起，上限 10s） |
| 上下文超窗 | `CONTEXT_WINDOW_EXCEEDED` | `dsh-compaction-basic` 压缩后重试 |

第二行的问题不是“不重试”，而是**退避尺度不对**：限流窗口是 60 秒，10 秒上限的重试全落在同一个窗口里，白烧 5 次预算。第一行干脆不重试。

两者本质都是“等窗口过去再来”，但每家的窗口、预算、减负方式不一样，所以本插件把这件事做成**策略**，而不是写死在某一个 provider 上。

## 策略

| policy | 管谁 | 认哪些失败 | 等待 | 预算 | 压缩 |
|---|---|---|---|---|---|
| `off` | — | — | — | — | — |
| `auto` | 按 provider 名自动匹配下面两套 | — | — | — | — |
| `deepseek` | `deepseek-account` / `deepseek` / `deepseek-api` | `QUOTA`（限速措辞）、`RATE_LIMIT` | 对齐 60s 窗口，2s–180s | 3 次 | > 30 万 token 先压一次 |
| `qwen-token-plan` | `qianwen-token-plan` / `qwen-token-plan` | `QUOTA` + TPM 措辞 | 对齐 60s 窗口，1s–300s | 4 次 | > 25 万 token 先压一次 |
| `generic` | 你自己填（必填） | `QUOTA` + TPM 措辞 | 对齐 60s 窗口，1s–120s | 2 次 | 关 |

`auto` 是默认值：失败请求的 provider 命中哪套预设就用哪套，都匹配不上就原样放行——装上即生效，也不会碰你其他模型。

## 处理流程

命中策略后：

```
429 → 记 llm/retry（可重放）→ 等到下一个窗口边界 → tokenMeter 量上下文
    → 超过策略阈值：compactIfNeeded(agent, 'context-overflow') 压一次
    → 返回 { kind: 'retry' }，这一步带的是压缩后的历史
```

**压缩刻意放在等待之后**：摘要请求本身要重发一遍上下文，先压等于让摘要自己撞限流；等窗口清空再压，压完的重试是小请求。

## 配置

最小配置只有一行：

```yaml
- id: rate-limit-guard
  name: dsh-rate-limit-guard
  config:
    policy: deepseek        # 或 qwen-token-plan / auto / generic / off
```

需要偏离预设时逐字段覆盖（`0` / 空数组表示沿用预设；`maxRetries: 0` 例外，表示关闭本策略）：

```yaml
- id: rate-limit-guard
  name: dsh-rate-limit-guard
  config:
    policy: qwen-token-plan
    providers: [my-qwen-gateway]
    windowMs: 30000
    maxRetries: 2
    compactThresholdTokens: 400000
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `policy` | `auto` | 策略名 |
| `enabled` | `true` | 总开关 |
| `providers` | 预设 | provider 白名单（路由 id，不是模型 id） |
| `windowMs` | 预设 | 限流窗口宽度 |
| `maxRetries` | 预设 | 同一 `(provider, turn, step)` 的最大等待次数 |
| `minDelayMs` / `maxDelayMs` | 预设 | 单次等待的上下限 |
| `compactOnQuota` | `true` | 是否允许“先压再试” |
| `compactThresholdTokens` | 预设 | 上下文超过多少 token 才压 |

## 安装

发布到 npm 之后按包名装：

```powershell
dsh plugin --profile desktop add dsh-rate-limit-guard
```

**还没有 npm 包时**（仓库已公开、包名未发布），可以直接从 GitHub 的 tag 归档安装，不需要 npm 账号：

```powershell
dsh plugin --profile desktop add "https://github.com/xuantong/dsh-rate-limit-guard/archive/refs/tags/v0.1.0.tar.gz"
```

这条路径是 `npm install <tarball URL>` 能解析的规格，pnpm 同样接受；安装时会把 `lib/`、`cordis.patch.yml` 一起装进来，并解析 `dependencies` 里的 `@deepseek-ai/schemastery`（已实测可用）。

装完重启 DSH Desktop（bundle 列表在启动时读取）。

本地开发用 junction 链接源码：把 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-rate-limit-guard` 指向本目录，再把包名加进该 profile `package.json` 的 `dsh.profile.bundles`。

## 插件注册与发布要求

本插件是**纯宿主 bundle**（没有 `dsh.client`，不在 Web 界面注入任何东西）。要让 DSH 认它、让市场能装它，需要满足下面几条。

### 1. 包清单（`package.json`）

| 字段 | 要求 | 本仓库 |
|---|---|---|
| `name` | npm 上唯一的**无 scope** 包名；市场不收录 `@deepseek-ai/*` | `dsh-rate-limit-guard` |
| `type` | `module`（ESM） | ✅ |
| `main` / `exports` | 指向实现入口 | `lib/index.js` |
| `dsh.bundle.patch` | **必填**，指向补丁文件，且该文件必须在发布包里 | `./cordis.patch.yml` |
| `peerDependencies["@deepseek-ai/cordis"]` | 对齐目标 DSH 版本的 cordis | `4.0.4` |
| `files` | 必须包含 `lib/` 与补丁文件 | `lib/*.js`、`cordis.patch.yml`、`README.md` |

`dsh.bundle.patch` 是 DSH 判断“这是个插件”的唯一依据；市场的静态校验只读 `package.json` 和补丁文件是否在同一棵 Git tree 里，**不执行任何代码**。

### 2. 补丁文件（`cordis.patch.yml`）

顶层是 YAML 数组，至少一条 `insert`，行里写 `id` / `name` / 可选 `config`：

```yaml
- insert:
    - id: rate-limit-guard          # 加载器行 id：profile 用这个 id 覆盖配置
      name: dsh-rate-limit-guard    # 必须等于包名，写错加载失败
      config:
        policy: auto
```

- 同一 `id` 只插入一次；
- profile 侧覆盖配置时复用同一个 id：

  ```yaml
  - id: rate-limit-guard
    name: dsh-rate-limit-guard
    config:
      policy: qwen-token-plan
  ```

  `config` 是**整体替换**而不是深合并，所以覆盖时要把需要的字段写全。

### 3. 运行时契约

- 导出 `apply(ctx, config)`、`name`、`inject`、`Config` 四个符号；
- 本插件 `inject = []`：只挂扩展点，`tokenMeter` / `compaction` 通过 `ctx.get()` 按需取用，不强制依赖宿主服务；
- 配置错误快速失败：未知 `policy` 直接抛错（插件显示为 failed，而不是静默不生效）。

### 4. 发布

```powershell
npm publish
```

发布之后：

1. 给 GitHub 仓库加 **`dsh-plugin`** topic —— 1024 Store 的自动收集据此抓取，静态校验只看清单与补丁文件；
2. 可选、但进站更快：向 [imsai-sh/awesome-deepseek-harness-plugins](https://github.com/imsai-sh/awesome-deepseek-harness-plugins) 提一个**只包含一个** `catalog/plugins/<owner>--<repo>.json` 的 PR，换取分类与中文简介。

### 5. 安装后自检

```powershell
dsh plugin --profile desktop add dsh-rate-limit-guard
```

重启后日志里应出现：

```
rate-limit-guard: policy "auto" —按 provider 自动套用 deepseek / qwen-token-plan 预设
```

## 验证

```powershell
node test/smoke.mjs
```

覆盖：策略解析（预设/覆盖/未知策略/auto 匹配）、匹配层（TPM 措辞、欠费措辞放行、`RATE_LIMIT`、畸形负载）、等待层（窗口对齐、`providerRetryAfterMs`）、接管路径（事件顺序、预算、换 step 重置、白名单放行）、压缩路径（阈值、每步一次、失败降级、无后端）、取消与释放。

## 已知限制

- `auto` 只认表里列出的官方路由 id；自建网关请用 `generic` 并填 `providers`。
- 策略在插件加载时解析；换策略需要重启（或在插件页重新加载）。
- 压缩要发一次约「上下文规模」的摘要请求，吃的是同一个配额：它把「无限 429」变成「一次昂贵但能继续」，不是免费。
- 压缩失败（摘要同样被限流、或没有可压缩范围）只降级为纯等待重试，不会让回合失败。
- 预算账本在内存里（以 session 为弱键）；进程重启后同一步骤重新计数。

## 许可

[MIT](LICENSE)
