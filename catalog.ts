/** Live model discovery from Loki `GET /models`; no static list or cache fallback. */

import type { Model, ModelThinkingLevel, RefreshModelsContext, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
	CREDIT_TO_USD,
	LOKI_HEADERS,
	LOKI_PROVIDER_ID,
	type LokiApi,
	UPSTREAM,
} from "./config.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

type Cost = Model<LokiApi>["cost"];

interface ModelSpec {
	id: string;
	name: string;
	baseUrl?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	/** Effort levels the model accepts, as reported by Loki. */
	thinkingLevels?: readonly string[];
	/**
	 * Provider value for pi's `off` level, or `null` when the model refuses to
	 * disable thinking. Opus/Sonnet 5.5 are always-on adaptive thinking models and
	 * reject `thinking: {type:"disabled"}` with 400 `invalid_body`.
	 */
	offValue?: string | null;
	cost: Cost;
}

const ANTHROPIC_DEFAULT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const OPENAI_DEFAULT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

/** Always-on adaptive thinking models cannot turn thinking off. */
function isAlwaysThinking(modelId: string): boolean {
	return modelId.includes("5.5") || modelId.includes("5-5");
}

/**
 * Map pi's thinking levels onto the provider's effort values. A level the model
 * does not advertise is `null`, which hides it from `/thinking` and from cycling.
 */
function buildThinkingLevelMap(levels: readonly string[], offValue: string | null): ThinkingLevelMap {
	const has = (level: string) => levels.includes(level);
	return {
		off: offValue,
		// Loki has no "minimal" effort; fold it onto the lowest real level.
		minimal: has("low") ? "low" : null,
		low: has("low") ? "low" : null,
		medium: has("medium") ? "medium" : null,
		high: has("high") ? "high" : null,
		xhigh: has("xhigh") ? "xhigh" : null,
		max: has("max") ? "max" : null,
	};
}

function buildAnthropicModel(spec: ModelSpec): Model<"anthropic-messages"> {
	const reasoning = spec.reasoning ?? true;
	const levels = spec.thinkingLevels ?? ANTHROPIC_DEFAULT_LEVELS;
	const offValue = spec.offValue !== undefined ? spec.offValue : isAlwaysThinking(spec.id) ? null : "off";
	return {
		id: spec.id,
		name: spec.name,
		api: "anthropic-messages",
		provider: LOKI_PROVIDER_ID,
		baseUrl: spec.baseUrl ?? UPSTREAM,
		reasoning,
		thinkingLevelMap: reasoning ? buildThinkingLevelMap(levels, offValue) : undefined,
		input: ["text", "image"],
		cost: spec.cost,
		contextWindow: spec.contextWindow ?? 1_000_000,
		maxTokens: spec.maxTokens ?? 128_000,
		headers: LOKI_HEADERS,
		compat: {
			// Loki requires adaptive thinking and rejects budget-based thinking(enabled).
			// supportsMidConvoEffort / supportsMidConvoToolChanges stay off: Loki rejects
			// message-level output_config and tool_addition blocks.
			...(reasoning ? { forceAdaptiveThinking: true, supportsTemperature: false } : {}),
			supportsStrictTools: false,
		},
	};
}

function buildOpenAIResponsesModel(spec: ModelSpec): Model<"openai-responses"> {
	const reasoning = spec.reasoning ?? true;
	const levels = spec.thinkingLevels ?? OPENAI_DEFAULT_LEVELS;
	const offValue = spec.offValue !== undefined ? spec.offValue : levels.includes("none") ? "none" : null;
	return {
		id: spec.id,
		name: spec.name,
		api: "openai-responses",
		provider: LOKI_PROVIDER_ID,
		baseUrl: spec.baseUrl ?? UPSTREAM,
		reasoning,
		thinkingLevelMap: reasoning ? buildThinkingLevelMap(levels, offValue) : undefined,
		input: ["text", "image"],
		cost: spec.cost,
		contextWindow: spec.contextWindow ?? 1_050_000,
		maxTokens: spec.maxTokens ?? 128_000,
		headers: LOKI_HEADERS,
	};
}

function buildOpenAICompletionsModel(spec: ModelSpec): Model<"openai-completions"> {
	return {
		id: spec.id,
		name: spec.name,
		api: "openai-completions",
		provider: LOKI_PROVIDER_ID,
		baseUrl: spec.baseUrl ?? UPSTREAM,
		reasoning: spec.reasoning ?? false,
		input: ["text", "image"],
		cost: spec.cost,
		contextWindow: spec.contextWindow ?? 200_000,
		maxTokens: spec.maxTokens ?? 64_000,
		headers: LOKI_HEADERS,
	};
}

interface LokiUpstreamModel {
	id: string;
	name?: string;
	display_name?: string | null;
	publisher?: string | null;
	supported_endpoints?: string[];
	capabilities?: {
		limits?: { max_context_window_tokens?: number; max_output_tokens?: number };
		supports?: { reasoning_effort?: string[]; vision?: boolean } | null;
	} | null;
	billing?: {
		price_unit?: string;
		cost_per_input_token?: number;
		cost_per_output_token?: number;
		cache_write_cost_per_token?: number;
		cache_read_cost_per_token?: number;
	} | null;
}

/** Loki prices per token in CopilotCredit; pi expects USD per 1M tokens. */
function toUsdPerMillion(billing: LokiUpstreamModel["billing"]): Cost {
	if (!billing) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const factor = CREDIT_TO_USD * 1_000_000;
	const round = (n: number) => Math.round(n * 10_000) / 10_000;
	return {
		input: round((billing.cost_per_input_token ?? 0) * factor),
		output: round((billing.cost_per_output_token ?? 0) * factor),
		cacheRead: round((billing.cache_read_cost_per_token ?? 0) * factor),
		cacheWrite: round((billing.cache_write_cost_per_token ?? 0) * factor),
	};
}

const PI_EFFORT_LEVELS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** Pick the API implementation from `supported_endpoints`. Unknown shapes are skipped. */
function toPiModel(entry: LokiUpstreamModel, baseUrl: string): Model<LokiApi> | null {
	const endpoints = entry.supported_endpoints ?? [];
	const limits = entry.capabilities?.limits;
	const efforts = entry.capabilities?.supports?.reasoning_effort;
	const spec: ModelSpec = {
		id: entry.id,
		name: entry.display_name || entry.name || entry.id,
		baseUrl,
		contextWindow: limits?.max_context_window_tokens ?? 200_000,
		maxTokens: limits?.max_output_tokens,
		reasoning: Array.isArray(efforts) && efforts.length > 0,
		cost: toUsdPerMillion(entry.billing),
	};

	if (endpoints.includes("/v1/messages")) {
		const levels = (efforts ?? []).filter((e): e is ModelThinkingLevel => PI_EFFORT_LEVELS.has(e));
		return buildAnthropicModel({
			...spec,
			maxTokens: spec.maxTokens ?? (isAlwaysThinking(entry.id) || entry.id === "claude-opus-5" ? 128_000 : 64_000),
			thinkingLevels: levels.length > 0 ? levels : undefined,
		});
	}
	if (endpoints.includes("/responses")) {
		return buildOpenAIResponsesModel({
			...spec,
			maxTokens: spec.maxTokens ?? 128_000,
			thinkingLevels: efforts ?? undefined,
		});
	}
	if (endpoints.includes("/chat/completions")) {
		return buildOpenAICompletionsModel(spec);
	}
	return null;
}

/** Fetch the live catalog. Missing auth, HTTP and protocol failures are explicit errors. */
export async function fetchLokiModels(context: RefreshModelsContext): Promise<readonly Model<LokiApi>[]> {
	// `context.baseUrl` carries any models.json override.
	const baseUrl = (context.baseUrl || UPSTREAM).replace(/\/+$/, "");
	let token: string | undefined;
	if (context.credential?.type === "oauth") token = context.credential.access;
	else if (context.credential?.type === "api_key") token = context.credential.key;

	if (!token) throw new Error("Loki is not authenticated. Run /login loki before fetching /models.");

	const response = await fetch(`${baseUrl}/models`, {
		headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...LOKI_HEADERS },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(20_000)]),
	});
	if (!response.ok) {
		let detail = "";
		try {
			const errBody = (await response.json()) as { error?: { message?: unknown; code?: unknown } } | null;
			const msg = typeof errBody?.error?.message === "string" ? errBody.error.message.trim() : "";
			const code = typeof errBody?.error?.code === "string" ? errBody.error.code.trim() : "";
			if (msg || code) {
				detail = ` (${[code, msg].filter(Boolean).join(": ")})`;
			}
		} catch {
			// Ignore non-JSON error responses
		}
		const trace = extractLokiTrace(response.headers);
		const suffix = formatLokiTrace(trace);
		const baseMsg = `Loki GET /models failed: HTTP ${response.status}${detail}. No cached or static models were used.`;
		recordLokiError({ operation: "GET /models", endpoint: baseUrl, status: response.status, trace, message: baseMsg });
		throw new Error(`${baseMsg}${suffix ? ` ${suffix}` : ""}`);
	}

	let body: { data?: LokiUpstreamModel[] } | null;
	try {
		body = await response.json() as { data?: LokiUpstreamModel[] } | null;
	} catch {
		throw new Error("Invalid Loki /models JSON response");
	}
	if (!body || !Array.isArray(body.data)) throw new Error("Invalid Loki /models response format");

	const discovered = body.data
		.filter((entry): entry is LokiUpstreamModel => Boolean(entry) && typeof entry.id === "string")
		.map((entry) => toPiModel(entry, baseUrl))
		.filter((model): model is Model<LokiApi> => model !== null);

	// An empty upstream catalog is authoritative, not a reason to invent models.
	return discovered;
}
