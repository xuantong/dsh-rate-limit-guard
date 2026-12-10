/**
 * dsh-rate-limit-guard —— 宿主侧插件：把模型接口的限流失败，交给一套「按策略选择」
 * 的处理流程，而不是写死在某一个 provider 上。
 *
 * 背景：DSH 把限流报成两种完全不同的 code——
 * - 429 + `RATE_LIMIT`：dsh-llm-retry 会按它自己的短退避重试几次；
 * - 429 + `insufficient_quota` / `Allocated quota exceeded`：被 isQuotaExceededError
 *   归成终态 `QUOTA`，dsh-llm-retry 不接管，回合直接结束。
 * 两者本质都是“等一会儿再来”，但等待窗口、预算、要不要先压缩上下文，各家并不一样。
 *
 * 于是本插件只做一件事：**在 `agent/request-error` 上按策略接管限流失败**。
 * 策略来自 `lib/policies.js` 的内置预设（off / deepseek / qwen-token-plan / generic），
 * 用户配置里只写 `policy: deepseek` 这样的名字，就可以决定：
 *   1. 哪些 provider 的失败归它管；
 *   2. 哪些 code / 措辞算限流；
 *   3. 等多久、等几次（对齐限流窗口，而不是瞎退避）；
 *   4. 等完要不要先压一次上下文再重试。
 *
 * 处理流程（命中策略后）：
 *   - 记 `llm/retry`（可重放）→ 等到下一个窗口边界 → 量上下文 →
 *     超过策略阈值就先 `compactIfNeeded(agent, 'context-overflow')` → 返回 `{ kind: 'retry' }`。
 *   压缩刻意放在等待之后：摘要请求本身要重发一遍上下文，先压只会让摘要自己撞限流。
 *
 * 安全边界：
 * - 只认策略里的 provider / code / 措辞，任何一条不满足都 `next()`，行为与没装一致；
 * - 每个 (provider, turn, step) 的等待次数受策略预算约束，耗尽即放行终态；
 * - 同一步骤最多压缩一次；压缩失败只降级为纯等待，不影响重试；
 * - 等待可取消；插件释放后不再接管。
 *
 * @module dsh-rate-limit-guard
 */
import { randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
import { isThrottle, matchPresetForProvider, POLICY_IDS, POLICIES, resolvePolicy } from "./policies.js";

/** Cordis 插件名（诊断用；与 cordis.patch.yml 的 id 一致）。 */
const name = "rate-limit-guard";

/** 本插件不注入服务：tokenMeter / compaction 都按需通过 ctx.get 取用。 */
const inject = [];

/** 运行时 schema；`policy` 决定整套参数，其余是可选覆盖（缺省 = 沿用预设）。 */
const Config = z.object({
	policy: z.string().default("auto"),
	enabled: z.boolean().default(true),
	providers: z.array(z.string()),
	windowMs: z.number(),
	maxRetries: z.number(),
	minDelayMs: z.number(),
	maxDelayMs: z.number(),
	compactOnQuota: z.boolean().default(true),
	compactThresholdTokens: z.number()
});

/** 区间夹取。 */
function clamp(value, low, high) {
	return Math.min(Math.max(value, low), high);
}

/**
 * 计算本次重试的等待时长。
 * providerRetryAfterMs 有效时优先遵守；否则对齐到下一个限流窗口边界，
 * 第 n 次重试再多等 n-1 个完整窗口（服务端恢复慢时不至于贴着重试）。
 * @param retry - 从 1 开始的本次重试序号。
 * @param failure - 终止失败（可能带 providerRetryAfterMs）。
 * @param policy - 已解析策略（windowMs / minDelayMs / maxDelayMs）。
 * @param now - 当前毫秒时间戳，测试可注入。
 * @returns 等待毫秒数，夹在 [minDelayMs, maxDelayMs] 内。
 */
function delayFor(retry, failure, policy, now = Date.now()) {
	const after = failure === null || typeof failure !== "object" ? undefined : failure.providerRetryAfterMs;
	if (typeof after === "number" && Number.isFinite(after) && after > 0) {
		return clamp(after, policy.minDelayMs, policy.maxDelayMs);
	}
	const aligned = policy.windowMs - (now % policy.windowMs);
	return clamp(aligned + policy.windowMs * (retry - 1), policy.minDelayMs, policy.maxDelayMs);
}

/**
 * 可取消等待：abort 时不留下悬挂定时器。
 * @param delayMs - 等待毫秒数。
 * @param signal - 融合信号（turn 信号 + 插件生命周期）。
 * @returns 正常等到为 true，被取消为 false。
 */
function cancellableDelay(delayMs, signal) {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, delayMs);
		function onAbort() {
			clearTimeout(timer);
			resolve(false);
		}
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * 在 agent 自己的上下文里取服务。
 *
 * 压缩后端挂在 preset 的隔离 realm 里，宿主 realm 的同名服务可能是空的，
 * 所以先问 `agent.ctx`（会话真正在用的那套），再退回插件自己的 ctx。
 * @param agent - 出现失败的 agent（可能没有 ctx）。
 * @param ctx - 插件上下文（兜底）。
 * @param service - 服务名（'compaction' / 'tokenMeter'）。
 * @returns 服务实例，或 null。
 */
function serviceOf(agent, ctx, service) {
	for (const scope of [agent?.ctx, ctx]) {
		if (scope === null || scope === undefined || typeof scope.get !== "function") continue;
		try {
			const found = scope.get(service);
			if (found !== null && found !== undefined) return found;
		}
		catch {
			// 服务不在该 realm 的链上：继续试下一个作用域。
		}
	}
	return null;
}

/**
 * 用 tokenMeter 量当前请求规模。
 *
 * 429 回包里没有 token 数，而 meter 会优先锚定上一次成功请求的 provider usage，
 * 再用表层增量补齐——是本地能拿到的最接近真实值的一把尺子。
 * @param agent - 出现失败的 agent。
 * @param ctx - 插件上下文（兜底）。
 * @returns 估计 token 数；量不到时为 0（等价于不触发压缩）。
 */
function measureTokens(agent, ctx) {
	const meter = serviceOf(agent, ctx, "tokenMeter");
	if (meter === null || typeof meter.measure !== "function") return 0;
	try {
		const measurement = meter.measure(agent.session);
		const tokens = measurement?.totalTokens;
		return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
	}
	catch {
		return 0;
	}
}

/**
 * 主动压缩一次上下文（不依赖阈值策略，走 context-overflow 分支）。
 *
 * 与 dsh-compaction-basic 自己的溢出恢复同一入口：先剪枝超大工具结果，
 * 再摘掉最旧的可压缩范围。用 replaceGeneration 是否前进判定“真的生效了”，
 * 因为摘要失败时后端可能已经完成只剪枝那一步（那也算有进展）。
 * @param agent - 出现失败的 agent。
 * @param ctx - 插件上下文（兜底）。
 * @param signal - 取消信号。
 * @returns { attempted, advanced, result }；attempted=false 表示没有可用后端。
 */
async function compactContext(agent, ctx, signal) {
	const engine = serviceOf(agent, ctx, "compaction");
	const session = agent?.session;
	if (engine === null || typeof engine.compactIfNeeded !== "function" || session?.surface === undefined) {
		return { attempted: false, advanced: false };
	}
	const before = typeof session.surface.replaceGeneration === "number" ? session.surface.replaceGeneration : 0;
	try {
		const result = await engine.compactIfNeeded(agent, "context-overflow", signal);
		const after = typeof session.surface.replaceGeneration === "number" ? session.surface.replaceGeneration : before;
		return { attempted: true, advanced: after > before, result };
	}
	catch (error) {
		return { attempted: true, advanced: false, error };
	}
}

/**
 * 挂载插件。
 * @param ctx - 插件上下文。
 * @param config - 经 {@link Config} 校验的配置。
 */
function apply(ctx, config) {
	const policy = resolvePolicy(config);
	// `policy: auto` 只在拿到 provider 时才知道该套哪套预设，所以按 provider 懒解析并缓存。
	const auto = policy.id === "auto";
	const rawConfig = config === null || typeof config !== "object" ? {} : config;
	const autoCache = new Map();

	/**
	 * 取本次请求该用的策略。
	 * @param provider - 失败请求的 provider id。
	 * @returns 已解析策略；自动匹配失败时为 null（等价于放行）。
	 */
	function policyFor(provider) {
		if (!auto) return policy;
		if (autoCache.has(provider)) return autoCache.get(provider);
		const matched = matchPresetForProvider(provider);
		const resolved = matched === null ? null : resolvePolicy({ ...rawConfig, policy: matched });
		autoCache.set(provider, resolved);
		return resolved;
	}

	const log = {
		info: ctx.logger?.info?.bind(ctx.logger) ?? (() => {}),
		warn: ctx.logger?.warn?.bind(ctx.logger) ?? (() => {})
	};
	const lifetime = new AbortController();
	const active = new Set();
	// 预算账本：session -> Map("provider|turn|step" -> {retry, retryId, compacted})。
	// 以 session 对象为弱键，step 进 key 即等价于「每步重置预算」。
	const ledgers = new WeakMap();

	log.info(auto
		? `rate-limit-guard: policy "auto" —按 provider 自动套用 deepseek / qwen-token-plan 预设`
		: `rate-limit-guard: policy "${policy.id}" (${policy.label}) — providers [${policy.providers.join(", ")}], `
			+ `codes [${policy.codes.join(", ")}], window ${policy.windowMs}ms, retries ${policy.maxRetries}, `
			+ `compact ${policy.compact.enabled ? `over ${policy.compact.thresholdTokens} tokens` : "off"}`);
	if (!auto && !policy.enabled) {
		log.warn(`rate-limit-guard: policy "${policy.id}" is not active (disabled, no providers, or zero retries)`);
	}

	function track(operation) {
		const tracked = operation.finally(() => active.delete(tracked));
		active.add(tracked);
		return tracked;
	}

	/**
	 * 记录一次计划中的重试（尽力而为：写失败不影响恢复能力）。
	 * @param session - agent 会话。
	 * @param type - 事件类型。
	 * @param data - 事件负载。
	 */
	function persist(session, type, data) {
		if (session === undefined || session === null || typeof session.append !== "function") return;
		try {
			session.append(type, data);
		} catch (error) {
			log.warn(`rate-limit-guard: durable "${type}" record rejected, continuing anyway: %o`, error);
		}
	}

	/**
	 * waterfall 处理器：命中策略就等窗口后重跑该步骤，必要时先压缩上下文。
	 * @param payload - { agent, turn, step, provider, failure, retryPolicy, signal }。
	 * @param next - waterfall 下游（此处即终止路径）。
	 * @returns { kind: 'retry' } 表示重跑；其余返回值与不接管时一致。
	 */
	async function recover({ agent, turn, step, provider, failure, signal }, next) {
		const selected = policyFor(provider);
		if (selected === null || !selected.enabled) return next();
		if (!selected.providers.includes(provider)) return next();
		if (!isThrottle(failure, selected)) return next();

		const session = agent === null || agent === undefined ? undefined : agent.session;
		const budgetKey = `${String(provider)}|${String(turn)}|${String(step)}`;
		let ledger;
		if (session !== undefined && session !== null) {
			ledger = ledgers.get(session);
			if (ledger === undefined) {
				ledger = new Map();
				ledgers.set(session, ledger);
			}
		}
		const previous = ledger?.get(budgetKey);
		const retry = (previous?.retry ?? 0) + 1;
		if (retry > selected.maxRetries) {
			log.warn(`rate-limit-guard: provider "${provider}" still throttled after ${selected.maxRetries} waits (policy "${selected.id}"); giving the turn back to the terminal path`);
			return next();
		}
		const retryId = previous?.retryId ?? randomUUID();
		ledger?.set(budgetKey, { retry, retryId, compacted: previous?.compacted === true });

		const signals = [signal, lifetime.signal].filter((candidate) => candidate !== undefined && candidate !== null);
		const fused = signals.length > 0 ? AbortSignal.any(signals) : new AbortController().signal;
		if (fused.aborted) return undefined;

		const delayMs = delayFor(retry, failure, selected);
		const policyKey = JSON.stringify(["rate-limit-guard", selected.id, selected.windowMs, selected.maxRetries, selected.maxDelayMs]);
		// 先持久、后等待：崩溃或取消不会留下不可见的待处理重试。
		persist(session, "llm/retry", {
			retryId,
			turn,
			step,
			provider,
			mode: "normal",
			policyKey,
			retry,
			maxRetries: selected.maxRetries,
			delayMs,
			failure
		});
		log.info(`rate-limit-guard: provider "${provider}" throttled; policy "${selected.id}" waits ${delayMs} ms (attempt ${retry}/${selected.maxRetries})`);
		if (!await cancellableDelay(delayMs, fused)) return undefined;

		// 窗口刚清空：此刻发摘要请求不会被自己的上下文顶出去。
		const tokens = selected.compact.enabled && previous?.compacted !== true ? measureTokens(agent, ctx) : 0;
		if (tokens >= selected.compact.thresholdTokens) {
			const entry = ledger?.get(budgetKey);
			if (entry !== undefined) entry.compacted = true;
			log.info(`rate-limit-guard: context is ~${tokens} tokens (threshold ${selected.compact.thresholdTokens}); compacting once before retrying`);
			const outcome = await compactContext(agent, ctx, fused);
			if (outcome.advanced) {
				log.info(`rate-limit-guard: compaction freed the context; retrying step on the reduced surface`);
			}
			else {
				log.warn(`rate-limit-guard: compaction made no progress (%s); retrying on the current surface`,
					outcome.attempted ? (outcome.error instanceof Error ? outcome.error.message : "no range compacted") : "no compaction backend mounted");
			}
			if (fused.aborted) return undefined;
		}
		persist(session, "llm/retry-started", { retryId, turn, step, retry });
		return { kind: "retry" };
	}

	const dispose = ctx.on("agent/request-error", (payload, next) => {
		// 释放后仍可能被 waterfall 捕获到的旧回调，一律不再进入恢复。
		if (lifetime.signal.aborted) return Promise.resolve(undefined);
		return track(recover(payload, next));
	});
	ctx.effect(() => async () => {
		dispose();
		lifetime.abort(new Error("rate-limit-guard plugin disposed"));
		await Promise.allSettled([...active]);
	}, "rate-limit-guard: abort and drain active recovery");
}

export {
	Config,
	POLICIES,
	POLICY_IDS,
	apply,
	compactContext,
	delayFor,
	inject,
	isThrottle,
	matchPresetForProvider,
	measureTokens,
	name,
	resolvePolicy,
	serviceOf
};
