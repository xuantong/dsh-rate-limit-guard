# dsh-rate-limit-guard

**一句话：AI 干到一半被服务商「限流」打断时，这个插件替你等一会儿、必要时把对话瘦身，然后接着干——而不是直接报错收场。**

装上默认就生效，不用配置。

## 你遇到过的情况

用 DeepSeek Harness 跑长任务时，聊天突然停住，冒出一句：

> 当前请求的额度已用尽

或者重试延迟几十秒后还是失败。这多半**不是钱用完了**，而是服务商的「每分钟用量限制」：一分钟内发的 token 太多，它让你歇一分钟再来。可 DSH 默认不认识这种「歇一会儿就好」的错误——要么直接终止，要么用几秒钟的短间隔瞎重试，全撞在同一个限制窗口里。

本插件补上这块：

1. **认出限流**——只认「等一等就能好」的那几种报错；真正的欠费、封号照样正常报错，不会被掩盖；
2. **等对时间**——算准下一个分钟窗口再重试，不浪费次数；
3. **必要时瘦身**——如果你的对话已经大到「一发出去就顶满配额」，它会先触发一次官方的上下文压缩（相当于自动 `/compact`），把几十万字的历史换成摘要，之后每步都变小；
4. **有节制**——同一步最多等 3–4 次，等不到就交回正常报错流程，绝不无限循环。

## 安装

```powershell
dsh plugin --profile desktop add dsh-rate-limit-guard
```

装完**重启 DSH Desktop** 即可。日志里看到这一行就说明生效了：

```
rate-limit-guard: policy "auto" —按 provider 自动套用 deepseek / qwen-token-plan 预设
```

## 使用：你只需要选一个策略

默认 `auto`：看报错来自哪家模型，自动用对应的处理方式。**大多数人什么都不用改。**

想指定的话，在 profile 的 `cordis.patch.yml` 里写一行：

```yaml
- id: rate-limit-guard
  name: dsh-rate-limit-guard
  config:
    policy: deepseek     # 换成你用的那家
```

| 你用的模型 | policy 填 | 效果 |
|---|---|---|
| DeepSeek 官方 | `deepseek` | 等到下一分钟，最多试 3 次；对话超过 30 万 token 先瘦身 |
| 千问 Token Plan / 百炼 | `qwen-token-plan` | 等到下一分钟，最多试 4 次；对话超过 25 万 token 先瘦身 |
| 不确定 / 混着用 | `auto`（默认） | 按报错来源自动选上面两套 |
| 自建网关、中转站 | `generic` | 保守模式：最多 2 次，不自动瘦身；需自己填 `providers` |
| 不想要这个功能 | `off` | 等于没装 |

> 「provider」指你在 DSH 设置里那条**接口线路**的名字（比如 `deepseek-account`、`qianwen-token-plan`），不是模型名。`auto` 认得官方线路；自建线路用 `generic` 并把线路名填进 `providers`。

## 生效时你会看到什么

聊天里出现重试提示（和 DSH 自带的重试提示同款），日志依次是：

```
rate-limit-guard: provider "qianwen-token-plan" throttled; policy "qwen-token-plan" waits 50654 ms (attempt 1/4)
rate-limit-guard: context is ~508000 tokens (threshold 250000); compacting once before retrying
rate-limit-guard: compaction freed the context; retrying step on the reduced surface
```

翻译成人话：**「被限流了，等 50 秒 → 对话太大了，先压缩一次 → 压完了，用瘦身后的对话重试」**。

为什么先等再压？压缩本身也要把整段对话发给模型做摘要——不等窗口清空就压，摘要请求自己也会被限流。

## 常见问题

**会不会把真正的欠费也当成限流一直重试？**
不会。真正的余额不足、欠费、封号有各自的报错措辞，插件只认「每分钟限流」那几种写法，其余原样放行。

**瘦身（压缩）免费吗？**
不免费。压缩要发一次和对话差不多大的摘要请求，会消耗配额。它把「反复失败干不下去」变成「贵一次但能继续」。真正的省钱办法还是别让对话长到几十万 token：独立任务开新会话、大任务拆开跑。

**改了配置怎么生效？**
重启 DSH Desktop，或在插件页里重新加载本插件。

**和其他重试插件冲突吗？**
不要和同类插件（比如 dsh-tpm-quota-retry）同时装：都挂在同一个错误处理点上，先装的生效，后装的永远轮不到。

**自建网关怎么配？**

```yaml
- id: rate-limit-guard
  name: dsh-rate-limit-guard
  config:
    policy: generic
    providers: [my-gateway]        # 你的线路名
    maxRetries: 2
```

## 进阶：逐项微调

预设不合适时可以覆盖单个参数（写在同一个 `config` 里）：

| 字段 | 含义 | 不填时 |
|---|---|---|
| `providers` | 生效的线路名列表 | 用预设 |
| `windowMs` | 限流窗口宽度（毫秒），默认按 60 秒对齐 | 用预设 |
| `maxRetries` | 同一步最多等几次；填 `0` = 关闭本策略 | 用预设 |
| `minDelayMs` / `maxDelayMs` | 单次等待的下限 / 上限 | 用预设 |
| `compactOnQuota` | `false` = 只等待、不瘦身 | `true` |
| `compactThresholdTokens` | 对话超过多少 token 才瘦身 | 用预设 |
| `enabled` | 总开关 | `true` |

例：千问线路，但只等 2 次、40 万 token 才瘦身：

```yaml
- id: rate-limit-guard
  name: dsh-rate-limit-guard
  config:
    policy: qwen-token-plan
    maxRetries: 2
    compactThresholdTokens: 400000
```

注意：`config` 覆盖是**整体替换**，把你需要的字段写全。

## 已知限制

- `auto` 只认官方线路名；自建线路用 `generic` + `providers`。
- 等待次数记在内存里，重启后重新计数（不影响安全性，最多多等一轮）。
- 瘦身失败（摘要也被限流、或没有可压缩内容）时自动退回「只等待重试」，不会让回合失败。
- 瘦身最多每步一次，不会反复压缩。

---

<details>
<summary><b>开发者参考：注册要求、发布流程、实现细节</b>（普通用户不用看）</summary>

### 包清单（`package.json`）

| 字段 | 要求 | 本仓库 |
|---|---|---|
| `name` | npm 上唯一的**无 scope** 包名；市场不收录 `@deepseek-ai/*` | `dsh-rate-limit-guard` |
| `type` | `module`（ESM） | ✅ |
| `main` / `exports` | 指向实现入口 | `lib/index.js` |
| `dsh.bundle.patch` | **必填**，指向补丁文件，且该文件必须在发布包里 | `./cordis.patch.yml` |
| `peerDependencies["@deepseek-ai/cordis"]` | 对齐目标 DSH 版本的 cordis | `4.0.4` |
| `files` | 必须包含 `lib/` 与补丁文件 | `lib/*.js`、`cordis.patch.yml`、`README.md` |

`dsh.bundle.patch` 是 DSH 判断「这是个插件」的唯一依据；市场的静态校验只读 `package.json` 和补丁文件是否在同一棵 Git tree 里，**不执行任何代码**。

### 补丁文件（`cordis.patch.yml`）

顶层是 YAML 数组，至少一条 `insert`：

```yaml
- insert:
    - id: rate-limit-guard          # 加载器行 id：profile 用这个 id 覆盖配置
      name: dsh-rate-limit-guard    # 必须等于包名，写错加载失败
      config:
        policy: auto
```

同一 `id` 只插入一次；profile 覆盖配置时复用同一个 id，`config` 整体替换而非深合并。

### 运行时契约

- 导出 `apply(ctx, config)`、`name`、`inject`、`Config`；
- `inject = []`：只挂 `agent/request-error` waterfall，`tokenMeter` / `compaction` 通过 `ctx.get()` 按需取用（先 `agent.ctx` 再宿主 ctx，兼容 preset 隔离 realm）；
- 未知 `policy` 加载时抛错，插件显示为 failed 而不是静默不生效。

### 实现要点

- 匹配：`QUOTA` 需二次过措辞筛（`Allocated quota exceeded` / `You exceeded your current quota`），欠费措辞放行；`RATE_LIMIT` 在 deepseek 策略下直接接管（`dsh-llm-retry` 的短退避耗尽后）；
- 等待：对齐 `windowMs` 边界，第 n 次多等 n-1 个窗口，`providerRetryAfterMs` 优先；可取消，释放时中止在途等待；
- 压缩：`compactIfNeeded(agent, 'context-overflow')`，用 `surface.replaceGeneration` 前进判定生效；每 `(provider, turn, step)` 至多一次；
- 记账：先持久 `llm/retry` 再等待，重试开始补 `llm/retry-started`，与 `dsh-llm-retry` 同款可重放契约。

### 发布

```powershell
npm publish        # 账号开了 2FA 时需 npm stage publish + approve
```

发布后给 GitHub 仓库加 **`dsh-plugin`** topic（1024 Store 自动收集的依据）；想立刻进站可向
[imsai-sh/awesome-deepseek-harness-plugins](https://github.com/imsai-sh/awesome-deepseek-harness-plugins)
提一个只含 `catalog/plugins/xuantong--dsh-rate-limit-guard.json` 的 PR（本仓库 `market/` 目录有现成条目）。

### 测试

```powershell
node test/smoke.mjs    # 36 项
```

覆盖：策略解析（预设/覆盖/未知/auto 匹配）、匹配层（TPM 措辞、欠费放行、RATE_LIMIT、畸形负载）、等待层（窗口对齐、providerRetryAfterMs）、接管路径（事件顺序、预算、换 step 重置、白名单放行）、压缩路径（阈值、每步一次、失败降级、无后端）、取消与释放。

### 不发布 npm 时的安装方式

```powershell
dsh plugin --profile desktop add "https://github.com/xuantong/dsh-rate-limit-guard/archive/refs/tags/v0.1.0.tar.gz"
```

pnpm 接受 tarball URL 规格，`lib/` 与补丁一起装入，依赖正常解析（已实测）。

### 本地开发

junction 链接源码：把 `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-rate-limit-guard` 指向本目录，再把包名加进该 profile `package.json` 的 `dsh.profile.bundles`。

</details>

## 许可

[MIT](LICENSE)
