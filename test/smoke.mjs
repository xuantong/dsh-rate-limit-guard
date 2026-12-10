/**
 * dsh-rate-limit-guard 冒烟：策略解析 + 接管/放行路径。
 *
 * 运行：node test/smoke.mjs
 */
import assert from "node:assert/strict";
import {
	Config,
	POLICIES,
	POLICY_IDS,
	apply,
	delayFor,
	isThrottle,
	matchPresetForProvider,
	measureTokens,
	name,
	resolvePolicy
} from "../lib/index.js";

/** 百炼 Token Plan 的真实 429 报文。 */
const QWEN_429 = "429: {\"message\":\"Allocated quota exceeded, please increase your quota limit. For details, see: "
	+ "https://www.alibabacloud.com/help/en/model-studio/error-code#token-limit\",\"id\":\"f228b7f2-4106-4ebd-b009-b4baf8debacf\","
	+ "\"type\":\"insufficient_quota\",\"code\":\"insufficient_quota\"}";
/** DeepSeek 官方 429 措辞。 */
const DEEPSEEK_429 = "429: {\"error\":{\"message\":\"Rate limit reached for requests\",\"type\":\"rate_limit_error\"}}";

const DOWNSTREAM = Symbol("downstream-terminal");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 极简 ctx：只实现本插件用到的 on / effect / logger / get。 */
function makeCtx() {
	const listeners = new Map();
	const disposers = [];
	const services = new Map();
	const logs = [];
	return {
		listeners,
		disposers,
		services,
		logs,
		get(service) {
			return services.get(service);
		},
		logger: {
			info(message) { logs.push(String(message)); },
			warn(message) { logs.push(String(message)); }
		},
		on(event, callback) {
			listeners.set(event, callback);
			return () => listeners.delete(event);
		},
		effect(factory) {
			disposers.push(factory());
		}
	};
}

/** 假 agent：session.append 记录器 + 可推进的 surface generation。 */
function makeAgent() {
	const appended = [];
	return {
		appended,
		session: {
			surface: { replaceGeneration: 0 },
			append(type, data) {
				appended.push({ type, data });
				return { seq: appended.length };
			}
		}
	};
}

const next = async () => DOWNSTREAM;

/** 构造一次限流失败的 waterfall 负载。 */
function makePayload(agent, overrides = {}) {
	return {
		agent,
		turn: 3,
		step: 46,
		provider: "qianwen-token-plan",
		failure: { code: "QUOTA", message: QWEN_429 },
		signal: new AbortController().signal,
		...overrides
	};
}

/** 假 tokenMeter：固定报一个规模。 */
function makeMeter(tokens) {
	return { measure: () => ({ totalTokens: tokens }) };
}

/** 假压缩后端：记录调用，并推进 surface generation（表示历史真的被换掉了）。 */
function makeEngine(agent, { advance = true, fail = false } = {}) {
	const calls = [];
	return {
		calls,
		async compactIfNeeded(target, trigger) {
			calls.push(trigger);
			if (fail) throw new Error("summary request hit the same throttle");
			if (advance && target?.session?.surface) target.session.surface.replaceGeneration += 1;
			return { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 400000 };
		}
	};
}

const results = [];
async function check(label, fn) {
	try {
		await fn();
		results.push(`PASS  ${label}`);
	} catch (error) {
		results.push(`FAIL  ${label}\n      ${error.message}`);
		process.exitCode = 1;
	}
}

// ── 策略层 ─────────────────────────────────────────────────────────────────
await check("插件名与内置策略表符合约定", () => {
	assert.equal(name, "rate-limit-guard");
	assert.deepEqual(POLICY_IDS, ["off", "auto", "deepseek", "qwen-token-plan", "generic"]);
	for (const policy of Object.values(POLICIES)) {
		assert.ok(policy.maxRetries >= 0, `${policy.id}: maxRetries`);
		assert.ok(policy.windowMs > 0, `${policy.id}: windowMs`);
	}
});

await check("默认 policy 是 auto：按 provider 自动生效", async () => {
	const policy = resolvePolicy({});
	assert.equal(policy.id, "auto");
	assert.equal(policy.enabled, false, "auto 自身没有固定 providers");

	const ctx = makeCtx();
	apply(ctx, { windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");
	assert.deepEqual(await listener(makePayload(makeAgent()), next), { kind: "retry" }, "qwen 路由命中预设");
	assert.equal(await listener(makePayload(makeAgent(), { provider: "my-gateway" }), next), DOWNSTREAM, "未知 provider 放行");
});

await check("未知 policy 直接快速失败，并列出可选值", () => {
	assert.throws(() => resolvePolicy({ policy: "nope" }), /unknown policy "nope".*deepseek/);
});

await check("预设带有完整处理参数（deepseek / qwen-token-plan）", () => {
	const deepseek = resolvePolicy({ policy: "deepseek" });
	assert.deepEqual(deepseek.providers, ["deepseek-account", "deepseek", "deepseek-api"]);
	assert.deepEqual(deepseek.codes, ["QUOTA", "RATE_LIMIT"]);
	assert.equal(deepseek.windowMs, 60000);
	assert.equal(deepseek.maxRetries, 3);
	assert.deepEqual(deepseek.compact, { enabled: true, thresholdTokens: 300000 });
	assert.equal(deepseek.enabled, true);

	const qwen = resolvePolicy({ policy: "qwen-token-plan" });
	assert.deepEqual(qwen.providers, ["qianwen-token-plan", "qwen-token-plan"]);
	assert.deepEqual(qwen.codes, ["QUOTA"]);
	assert.equal(qwen.maxRetries, 4);
	assert.equal(qwen.compact.thresholdTokens, 250000);
});

await check("逐字段覆盖：0 / 空数组沿用预设（maxRetries: 0 例外，显式关闭）", () => {
	const policy = resolvePolicy({
		policy: "qwen-token-plan",
		providers: ["my-gateway"],
		windowMs: 30000,
		minDelayMs: 0,
		compactThresholdTokens: 500000
	});
	assert.deepEqual(policy.providers, ["my-gateway"]);
	assert.equal(policy.windowMs, 30000, "explicit override wins");
	assert.equal(policy.maxRetries, 4, "unset → preset");
	assert.equal(policy.minDelayMs, 1000, "0 means preset");
	assert.equal(policy.compact.thresholdTokens, 500000);

	const disabled = resolvePolicy({ policy: "qwen-token-plan", maxRetries: 0 });
	assert.equal(disabled.maxRetries, 0);
	assert.equal(disabled.enabled, false, "0 retries disables the policy");
});

await check("compactOnQuota: false 只关压缩，不关重试", () => {
	const policy = resolvePolicy({ policy: "deepseek", compactOnQuota: false });
	assert.equal(policy.compact.enabled, false);
	assert.equal(policy.maxRetries, 3);
});

await check("generic 没填 providers → 不激活", () => {
	const policy = resolvePolicy({ policy: "generic" });
	assert.equal(policy.providers.length, 0);
	assert.equal(policy.enabled, false);
	assert.equal(resolvePolicy({ policy: "generic", providers: ["gw"] }).enabled, true);
});

await check("auto：按 provider 匹配预设，匹配不上就返回 null", () => {
	assert.equal(matchPresetForProvider("qianwen-token-plan"), "qwen-token-plan");
	assert.equal(matchPresetForProvider("qwen-token-plan"), "qwen-token-plan");
	assert.equal(matchPresetForProvider("deepseek-account"), "deepseek");
	assert.equal(matchPresetForProvider("my-gateway"), null);
	assert.equal(matchPresetForProvider(undefined), null);
	assert.equal(matchPresetForProvider(""), null);
	assert.equal(resolvePolicy({ policy: "auto" }).id, "auto");
});

await check("enabled: false 覆盖一切", () => {
	assert.equal(resolvePolicy({ policy: "qwen-token-plan", enabled: false }).enabled, false);
});

await check("Config 导出可用（DSH 用它校验补丁层配置）", () => {
	assert.equal(typeof Config, "function");
});

// ── 匹配层 ─────────────────────────────────────────────────────────────────
await check("isThrottle：qwen 策略认 TPM 措辞", () => {
	const policy = resolvePolicy({ policy: "qwen-token-plan" });
	assert.equal(isThrottle({ code: "QUOTA", message: QWEN_429 }, policy), true);
	assert.equal(isThrottle({ code: "QUOTA", message: "You exceeded your current quota, please check your plan" }, policy), true);
	assert.equal(isThrottle({ code: "QUOTA", message: DEEPSEEK_429 }, policy), false, "其他措辞不认");
});

await check("isThrottle：qwen 策略不接管欠费/余额措辞", () => {
	const policy = resolvePolicy({ policy: "qwen-token-plan" });
	for (const message of [
		"Access denied, please make sure your account is in good standing.",
		"400-Arrearage: your account has an overdue payment",
		"isv.OUT_OF_SERVICE",
		"Your API key has run out of credits or has an insufficient balance."
	]) {
		assert.equal(isThrottle({ code: "QUOTA", message }, policy), false, message);
	}
});

await check("isThrottle：deepseek 策略认 RATE_LIMIT，无需措辞", () => {
	const policy = resolvePolicy({ policy: "deepseek" });
	assert.equal(isThrottle({ code: "RATE_LIMIT", message: DEEPSEEK_429 }, policy), true);
	assert.equal(isThrottle({ code: "QUOTA", message: DEEPSEEK_429 }, policy), true);
	assert.equal(isThrottle({ code: "SERVER", message: DEEPSEEK_429 }, policy), false);
	assert.equal(isThrottle({ code: "QUOTA", message: "Insufficient balance" }, policy), false);
});

await check("isThrottle：畸形输入不抛且不命中", () => {
	const policy = resolvePolicy({ policy: "qwen-token-plan" });
	assert.equal(isThrottle(undefined, policy), false);
	assert.equal(isThrottle(null, policy), false);
	assert.equal(isThrottle("QUOTA", policy), false);
	assert.equal(isThrottle({ code: "QUOTA" }, policy), false);
	assert.equal(isThrottle({ code: "QUOTA", message: 42 }, policy), false);
});

await check("isThrottle：off 策略什么都不认", () => {
	const policy = resolvePolicy({ policy: "off" });
	assert.equal(isThrottle({ code: "QUOTA", message: QWEN_429 }, policy), false);
});

// ── 等待层 ─────────────────────────────────────────────────────────────────
await check("delayFor：默认对齐到下一个 60s 窗口", () => {
	const policy = resolvePolicy({ policy: "qwen-token-plan" });
	assert.equal(delayFor(1, {}, policy, 0), 60000);
	assert.equal(delayFor(1, {}, policy, 45000), 15000);
	assert.equal(delayFor(2, {}, policy, 45000), 75000);
	assert.equal(delayFor(9, {}, policy, 45000), 300000, "clamped at maxDelayMs");
});

await check("delayFor：providerRetryAfterMs 优先且被夹取", () => {
	const policy = resolvePolicy({ policy: "qwen-token-plan" });
	assert.equal(delayFor(1, { providerRetryAfterMs: 5000 }, policy, 45000), 5000);
	assert.equal(delayFor(1, { providerRetryAfterMs: 10 }, policy, 45000), 1000, "floor");
	assert.equal(delayFor(1, { providerRetryAfterMs: Number.NaN }, policy, 45000), 15000, "NaN falls back");
});

// ── 接管路径 ───────────────────────────────────────────────────────────────
await check("命中：返回 retry，先持久 llm/retry 再 llm/retry-started", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 80, minDelayMs: 10 });
	const listener = ctx.listeners.get("agent/request-error");
	assert.equal(typeof listener, "function", "listener registered");
	const agent = makeAgent();

	assert.deepEqual(await listener(makePayload(agent), next), { kind: "retry" });

	const [planned, started] = agent.appended;
	assert.equal(planned.type, "llm/retry");
	assert.equal(started.type, "llm/retry-started");
	assert.equal(planned.data.retry, 1);
	assert.equal(planned.data.provider, "qianwen-token-plan");
	assert.equal(planned.data.maxRetries, 4);
	assert.ok(planned.data.policyKey.includes("qwen-token-plan"), planned.data.policyKey);
	assert.ok(planned.data.delayMs >= 10 && planned.data.delayMs <= 80, `delay ${planned.data.delayMs}`);
	assert.deepEqual(started.data, { retryId: planned.data.retryId, turn: 3, step: 46, retry: 1 });
});

await check("预算：同一 (provider, turn, step) 第 5 次放行终态", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");
	const agent = makeAgent();
	for (let attempt = 1; attempt <= 4; attempt += 1) {
		assert.deepEqual(await listener(makePayload(agent), next), { kind: "retry" }, `attempt ${attempt}`);
	}
	assert.equal(await listener(makePayload(agent), next), DOWNSTREAM, "budget exhausted");
	assert.equal(agent.appended.filter((event) => event.type === "llm/retry").length, 4);
});

await check("预算：换 step 即重新计数", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "generic", providers: ["gw"], maxRetries: 1, windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");
	const agent = makeAgent();
	const payload = (step) => makePayload(agent, { provider: "gw", step });
	assert.deepEqual(await listener(payload(46), next), { kind: "retry" });
	assert.equal(await listener(payload(46), next), DOWNSTREAM);
	assert.deepEqual(await listener(payload(47), next), { kind: "retry" }, "new step → fresh budget");
});

await check("off / maxRetries 0 / enabled false 都不接管", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "off" });
	assert.equal(await ctx.listeners.get("agent/request-error")(makePayload(makeAgent()), next), DOWNSTREAM);

	const zero = makeCtx();
	apply(zero, { policy: "qwen-token-plan", maxRetries: 0 });
	assert.equal(await zero.listeners.get("agent/request-error")(makePayload(makeAgent()), next), DOWNSTREAM);

	const disabled = makeCtx();
	apply(disabled, { policy: "qwen-token-plan", enabled: false });
	assert.equal(await disabled.listeners.get("agent/request-error")(makePayload(makeAgent()), next), DOWNSTREAM);
});

await check("provider 不在策略白名单 → 原样放行", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");
	for (const provider of ["deepseek-account", "xiaomi", "openai"]) {
		assert.equal(await listener(makePayload(makeAgent(), { provider }), next), DOWNSTREAM, provider);
	}
});

await check("auto 策略：不同 provider 各自套用不同预设", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "auto", windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");

	const qwenAgent = makeAgent();
	assert.deepEqual(await listener(makePayload(qwenAgent), next), { kind: "retry" });
	assert.equal(qwenAgent.appended[0].data.maxRetries, 4, "qwen preset");

	const deepseekAgent = makeAgent();
	const deepseekPayload = makePayload(deepseekAgent, {
		provider: "deepseek-account",
		failure: { code: "RATE_LIMIT", message: DEEPSEEK_429 }
	});
	assert.deepEqual(await listener(deepseekPayload, next), { kind: "retry" });
	assert.equal(deepseekAgent.appended[0].data.maxRetries, 3, "deepseek preset");

	const strangerAgent = makeAgent();
	assert.equal(await listener(makePayload(strangerAgent, { provider: "my-gateway" }), next), DOWNSTREAM);
	assert.equal(strangerAgent.appended.length, 0, "unknown provider: no takeover");
});

await check("deepseek 策略：RATE_LIMIT 也能接管（llm-retry 放弃之后）", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "deepseek", windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");
	const agent = makeAgent();
	const payload = makePayload(agent, {
		provider: "deepseek-account",
		failure: { code: "RATE_LIMIT", message: DEEPSEEK_429 }
	});
	assert.deepEqual(await listener(payload, next), { kind: "retry" });
});

await check("providerRetryAfterMs 被遵守", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 5000, minDelayMs: 5 });
	const agent = makeAgent();
	const payload = makePayload(agent);
	payload.failure = { code: "QUOTA", message: QWEN_429, providerRetryAfterMs: 30 };
	const started = Date.now();
	assert.deepEqual(await ctx.listeners.get("agent/request-error")(payload, next), { kind: "retry" });
	const elapsed = Date.now() - started;
	assert.ok(elapsed >= 25 && elapsed < 2000, `waited ${elapsed}ms per providerRetryAfterMs`);
	assert.equal(agent.appended[0].data.delayMs, 30);
});

// ── 压缩路径 ───────────────────────────────────────────────────────────────
await check("measureTokens：没有 meter 时返回 0", () => {
	assert.equal(measureTokens(makeAgent(), makeCtx()), 0);
});

await check("measureTokens：取 meter 的 totalTokens", () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(512000));
	assert.equal(measureTokens(makeAgent(), ctx), 512000);
});

await check("压缩：低于阈值时只等待，不调用压缩", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(120000));
	const agent = makeAgent();
	const engine = makeEngine(agent);
	ctx.services.set("compaction", engine);
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });

	assert.deepEqual(await ctx.listeners.get("agent/request-error")(makePayload(agent), next), { kind: "retry" });
	assert.equal(engine.calls.length, 0, "below threshold → no compaction");
});

await check("压缩：超过阈值 → 等待后压缩一次，再返回 retry", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(520000));
	const agent = makeAgent();
	const engine = makeEngine(agent);
	ctx.services.set("compaction", engine);
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });

	assert.deepEqual(await ctx.listeners.get("agent/request-error")(makePayload(agent), next), { kind: "retry" });
	assert.deepEqual(engine.calls, ["context-overflow"]);
	assert.equal(agent.session.surface.replaceGeneration, 1, "surface really replaced");
	assert.equal(agent.appended.at(-1).type, "llm/retry-started");
});

await check("压缩：同一 (provider, turn, step) 只压一次", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(520000));
	const agent = makeAgent();
	const engine = makeEngine(agent);
	ctx.services.set("compaction", engine);
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	const listener = ctx.listeners.get("agent/request-error");

	assert.deepEqual(await listener(makePayload(agent), next), { kind: "retry" });
	assert.deepEqual(await listener(makePayload(agent), next), { kind: "retry" }, "second wait same step");
	assert.equal(engine.calls.length, 1, "one compaction per step");
});

await check("压缩失败不阻断重试", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(520000));
	const agent = makeAgent();
	const engine = makeEngine(agent, { fail: true });
	ctx.services.set("compaction", engine);
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });

	assert.deepEqual(await ctx.listeners.get("agent/request-error")(makePayload(agent), next), { kind: "retry" });
	assert.equal(engine.calls.length, 1);
	assert.equal(agent.session.surface.replaceGeneration, 0);
});

await check("没有压缩后端：只等待，照样重试", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(520000));
	const agent = makeAgent();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	assert.deepEqual(await ctx.listeners.get("agent/request-error")(makePayload(agent), next), { kind: "retry" });
});

await check("策略关闭压缩时，即使超阈值也不压", async () => {
	const ctx = makeCtx();
	ctx.services.set("tokenMeter", makeMeter(520000));
	const agent = makeAgent();
	const engine = makeEngine(agent);
	ctx.services.set("compaction", engine);
	apply(ctx, { policy: "qwen-token-plan", compactOnQuota: false, windowMs: 40, minDelayMs: 5 });
	assert.deepEqual(await ctx.listeners.get("agent/request-error")(makePayload(agent), next), { kind: "retry" });
	assert.equal(engine.calls.length, 0);
});

// ── 取消与释放 ─────────────────────────────────────────────────────────────
await check("等待期间 turn 取消：中止等待、不返回重试决定", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 3000, minDelayMs: 1000 });
	const agent = makeAgent();
	const controller = new AbortController();
	const pending = ctx.listeners.get("agent/request-error")(makePayload(agent, { signal: controller.signal }), next);
	await sleep(30);
	controller.abort(new Error("turn cancelled"));
	assert.equal(await pending, undefined, "aborted wait yields no decision");
	assert.equal(agent.appended.length, 1, "only the planned record");
});

await check("插件释放：中止在途等待，之后的回调不再接管", async () => {
	const ctx = makeCtx();
	apply(ctx, { policy: "qwen-token-plan", windowMs: 3000, minDelayMs: 1000 });
	const listener = ctx.listeners.get("agent/request-error");
	const agent = makeAgent();
	const pending = listener(makePayload(agent), next);
	await sleep(30);
	await ctx.disposers[0]();
	assert.equal(await pending, undefined);
	assert.equal(await listener(makePayload(makeAgent()), next), undefined, "disposed listener stops recovering");
});

await check("重复 apply 各自独立（互不串预算）", async () => {
	const first = makeCtx();
	const second = makeCtx();
	apply(first, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	apply(second, { policy: "qwen-token-plan", windowMs: 40, minDelayMs: 5 });
	const agentA = makeAgent();
	const agentB = makeAgent();
	const listenerA = first.listeners.get("agent/request-error");
	const listenerB = second.listeners.get("agent/request-error");
	assert.deepEqual(await listenerA(makePayload(agentA), next), { kind: "retry" });
	assert.deepEqual(await listenerB(makePayload(agentB), next), { kind: "retry" }, "second instance keeps its own budget");
});

console.log(results.join("\n"));
console.log(`\n${results.filter((line) => line.startsWith("PASS")).length}/${results.length} 通过`);
