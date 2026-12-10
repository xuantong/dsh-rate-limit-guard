/**
 * 限流处理策略（rate-limit policy）——本插件唯一的“业务配置面”。
 *
 * 设计目标：用户不需要理解 windowMs / retry / compaction 这些参数，
 * 只要选一个和自己模型路由对应的策略名（policy: 'deepseek' 或
 * policy: 'qwen-token-plan'），由预设给出整套处理方式；需要微调时再逐字段覆盖。
 *
 * 一个策略决定四件事：
 * 1. 管谁：providers 白名单（路由 id，不是模型 id）；
 * 2. 算不算限流：codes + phrases（QUOTA 才做措辞二次筛选，避免误碰真欠费）；
 * 3. 怎么等：windowMs 对齐窗口、minDelayMs 下限、maxDelayMs 上限、maxRetries 预算；
 * 4. 等完怎么减负：compact.enabled + compact.thresholdTokens。
 *
 * @module dsh-rate-limit-guard/policies
 */

/**
 * 分钟级 TPM 限流的措辞表（阿里云百炼文档点名的两种报法）。
 * 只用于 QUOTA code 的二次筛选：Arrearage / Access denied / out of credits
 * 这类真正的余额耗尽措辞必须继续走终态。
 */
export const TPM_PHRASES = [
	/\ballocated\s+quota\s+exceeded\b/i,
	/\bexceeded\s+your\s+current\s+quota\b/i
];

/** DeepSeek 官方 429 的常见措辞（用于 QUOTA code 的二次筛选）。 */
export const DEEPSEEK_PHRASES = [
	/\brate\s*limit/i,
	/\btoo\s+many\s+requests\b/i,
	/\brequests?\s+per\s+(?:minute|second)\b/i
];

/**
 * 内置预设。
 *
 * - `off`            完全关闭，行为与未安装一致；
 * - `deepseek`       DeepSeek 官方路由（deepseek-account / deepseek）：60s 窗口、3 次预算、30 万 token 起压缩；
 * - `qwen-token-plan` 百炼 Token Plan（qianwen-token-plan / qwen-token-plan）：60s 窗口、4 次预算、25 万 token 起压缩；
 * - `generic`        其他 OpenAI 兼容网关：只认 QUOTA + TPM 措辞，2 次预算，不自动压缩（需显式填 providers）。
 *
 * 预设是“出厂值”，任何字段都可以被用户配置覆盖；覆盖值为 0 / 空数组表示“沿用预设”。
 */
export const POLICIES = {
	off: {
		id: "off",
		label: "关闭",
		summary: "不接管任何失败，行为与未安装本插件一致。",
		providers: [],
		codes: [],
		phrases: TPM_PHRASES,
		windowMs: 60000,
		maxRetries: 0,
		minDelayMs: 1000,
		maxDelayMs: 60000,
		compact: { enabled: false, thresholdTokens: 0 }
	},
	auto: {
		id: "auto",
		label: "自动匹配",
		summary: "按失败请求的 provider 名自动套用 deepseek / qwen-token-plan 预设；都匹配不上就放行。",
		providers: [],
		codes: [],
		phrases: null,
		windowMs: 60000,
		maxRetries: 0,
		minDelayMs: 1000,
		maxDelayMs: 120000,
		compact: { enabled: false, thresholdTokens: 0 }
	},
	deepseek: {
		id: "deepseek",
		label: "DeepSeek 官方",
		summary: "429 多为每分钟限流：等到窗口边界，最多 3 次；上下文超过 30 万 token 时先压一次再重试。",
		providers: ["deepseek-account", "deepseek", "deepseek-api"],
		codes: ["QUOTA", "RATE_LIMIT"],
		phrases: DEEPSEEK_PHRASES,
		windowMs: 60000,
		maxRetries: 3,
		minDelayMs: 2000,
		maxDelayMs: 180000,
		compact: { enabled: true, thresholdTokens: 300000 }
	},
	"qwen-token-plan": {
		id: "qwen-token-plan",
		label: "千问 Token Plan / 百炼",
		summary: "429 被归成 QUOTA：等到分钟边界，最多 4 次；上下文超过 25 万 token 时先压一次再重试。",
		providers: ["qianwen-token-plan", "qwen-token-plan"],
		codes: ["QUOTA"],
		phrases: TPM_PHRASES,
		windowMs: 60000,
		maxRetries: 4,
		minDelayMs: 1000,
		maxDelayMs: 300000,
		compact: { enabled: true, thresholdTokens: 250000 }
	},
	generic: {
		id: "generic",
		label: "通用 OpenAI 兼容网关",
		summary: "只认 QUOTA + TPM 措辞，最多 2 次，不自动压缩；必须自己填 providers。",
		providers: [],
		codes: ["QUOTA"],
		phrases: TPM_PHRASES,
		windowMs: 60000,
		maxRetries: 2,
		minDelayMs: 1000,
		maxDelayMs: 120000,
		compact: { enabled: false, thresholdTokens: 0 }
	}
};

/** 可选策略 id，供报错信息与文档使用。 */
export const POLICY_IDS = Object.keys(POLICIES);

/** 允许被用户覆盖的等待类字段（0 或负数视为“沿用预设”）。 */
const NUMERIC_OVERRIDES = ["windowMs", "minDelayMs", "maxDelayMs"];

/**
 * 取一个“有意义的覆盖值”：正整数才算数，其余一律返回 undefined 表示沿用预设。
 * @param value - 用户配置里的原始值。
 * @returns 正规化后的正整数，或 undefined。
 */
function override(value) {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 取重试预算的覆盖值：0 是**有意义的**（显式关闭本策略），所以单独处理。
 * @param value - 用户配置里的原始值。
 * @returns 非负整数，或 undefined（沿用预设）。
 */
function retriesOverride(value) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 解析用户配置，得到一份可直接执行的策略。
 *
 * @param config - 插件配置（`policy` + 可选覆盖字段）。
 * @returns 解析后的策略：providers / codes / phrases / 等待参数 / compact 设置。
 * @throws 当 `policy` 不是已知 id 时快速失败，并在错误里列出可选值。
 */
export function resolvePolicy(config) {
	const raw = config === null || typeof config !== "object" ? {} : config;
	const requested = typeof raw.policy === "string" && raw.policy.length > 0 ? raw.policy : "auto";
	const preset = POLICIES[requested];
	if (preset === undefined) {
		throw new Error(`unknown policy "${requested}"; choose one of: ${POLICY_IDS.join(", ")}`);
	}

	const providers = Array.isArray(raw.providers) && raw.providers.length > 0
		? raw.providers.filter((name) => typeof name === "string" && name.length > 0)
		: [...preset.providers];

	const resolved = {
		id: preset.id,
		label: preset.label,
		summary: preset.summary,
		providers,
		codes: [...preset.codes],
		phrases: preset.phrases,
		windowMs: preset.windowMs,
		maxRetries: preset.maxRetries,
		minDelayMs: preset.minDelayMs,
		maxDelayMs: preset.maxDelayMs,
		compact: {
			enabled: preset.compact.enabled,
			thresholdTokens: preset.compact.thresholdTokens
		}
	};

	for (const field of NUMERIC_OVERRIDES) {
		const value = override(raw[field]);
		if (value !== undefined) resolved[field] = value;
	}
	const retries = retriesOverride(raw.maxRetries);
	if (retries !== undefined) resolved.maxRetries = retries;
	const threshold = override(raw.compactThresholdTokens);
	if (threshold !== undefined) {
		resolved.compact.thresholdTokens = threshold;
		resolved.compact.enabled = true;
	}
	if (raw.compactOnQuota === false) resolved.compact.enabled = false;

	resolved.enabled = raw.enabled !== false
		&& resolved.maxRetries > 0
		&& resolved.providers.length > 0;
	return resolved;
}

/**
 * 判断一次失败是否属于本策略要接管的“限流”。
 *
 * 规则：code 必须在策略 codes 内；其中 QUOTA 还要过措辞筛（策略 phrases 为 null
 * 时跳过措辞筛），这样真正的余额耗尽不会被当成限流重试。
 *
 * @param failure - agent/request-error 负载里的终止失败。
 * @param policy - 已解析策略（只需 codes / phrases）。
 * @returns 命中返回 true。
 */
export function isThrottle(failure, policy) {
	if (failure === null || typeof failure !== "object") return false;
	if (!policy.codes.includes(failure.code)) return false;
	if (failure.code !== "QUOTA" || policy.phrases === null) return true;
	const message = typeof failure.message === "string" ? failure.message : "";
	return policy.phrases.some((phrase) => phrase.test(message));
}

/**
 * 按 provider 名找到应该套用的预设 id（`policy: auto` 用）。
 * 只认确实带有固定处理方式的官方路由；匹配不上返回 null，表示放行。
 *
 * @param provider - 失败请求的 provider id。
 * @returns 预设 id（"deepseek" / "qwen-token-plan"），或 null。
 */
export function matchPresetForProvider(provider) {
	if (typeof provider !== "string" || provider.length === 0) return null;
	for (const id of ["deepseek", "qwen-token-plan"]) {
		if (POLICIES[id].providers.includes(provider)) return id;
	}
	return null;
}
