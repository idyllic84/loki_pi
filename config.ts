/**
 * Static configuration, endpoint validation, and shared constants.
 *
 * Custom endpoint selection from `/loki-endpoint` is stored in `~/.pi/agent/loki.json`
 * rather than `models.json`, so Pi's `ModelRuntime` uses the native Loki provider
 * directly without wrapping it in a static `models.json` overlay.
 */

export const LOKI_PROVIDER_ID = "loki";
export const LOKI_PROVIDER_NAME = "Microsoft Entra";

export const PROD_UPSTREAM = "https://loki.delve.office.com/api/v1/llmapi";
export const MSIT_UPSTREAM = "https://msit.loki.delve.office.com/api/v1/llmapi";
export const DF_UPSTREAM = "https://df.loki.delve.office.com/api/v1/llmapi";

/** Loki default upstream endpoint (`prod`). */
export const UPSTREAM = PROD_UPSTREAM;

const ENDPOINT_ALIASES: Readonly<Record<string, string>> = {
	prod: PROD_UPSTREAM,
	production: PROD_UPSTREAM,
	default: PROD_UPSTREAM,
	msit: MSIT_UPSTREAM,
	df: DF_UPSTREAM,
	dogfood: DF_UPSTREAM,
	sdf: DF_UPSTREAM,
};

/**
 * Resolve an endpoint alias (`prod` | `msit` | `df`) or validate a base URL.
 * Requires HTTPS (or HTTP loopback) with no embedded credentials, query, or hash
 * so Entra bearer tokens are never sent over cleartext remote connections.
 */
export function normalizeLokiEndpoint(input: string): string {
	const trimmed = input.trim();
	const alias = ENDPOINT_ALIASES[trimmed.toLowerCase()];
	if (alias) return alias;

	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new Error(`Invalid Loki endpoint "${input}". Use prod, msit, df, or an https:// URL.`);
	}
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error(
			"Loki endpoint requires an HTTPS base URL (or HTTP loopback) without credentials, query, or fragment.",
		);
	}
	return url.href.replace(/\/+$/, "");
}

/** Chat APIs this provider serves. Picked per model from `supported_endpoints`. */
export type LokiApi = "anthropic-messages" | "openai-responses" | "openai-completions";

// ---------------------------------------------------------------- Entra / MSAL

/** MSAL public client id. Defaults to the M365 Copilot desktop app (`0ec893e0-...`). */
export const CLIENT_ID = process.env.LOKI_CLIENT_ID || "0ec893e0-5785-4de6-99da-4ed124e5296c";
/** Target resource app id; the requested scope is `<resource>/.default`. */
export const LOKI_RESOURCE = process.env.LOKI_RESOURCE || "42c8f7bd-c7a8-4ba9-bc1c-91edfb716247";
export const AUTHORITY = "https://login.microsoftonline.com/organizations";

// ---------------------------------------------------------------- Requests

/** Default Loki API version header (`YYYY-MM-DD`). Override via `LOKI_API_VERSION`. */
export const LOKI_API_VERSION = process.env.LOKI_API_VERSION || "2026-10-21";

/** Headers Loki requires on every call (aligned with M365 Copilot desktop Code tab). */
export const LOKI_HEADERS: Record<string, string> = {
	"X-ClientType": "Copilot",
	"X-ClientFeature": "LlmApiProxy",
	"X-ClientScenario": "Code",
	"X-HostPlatform": "Windows",
	"X-Llm-Api-Version": LOKI_API_VERSION,
};

/**
 * Top-level request fields Loki rejects.
 *
 * Pi itself never emits these; they are Anthropic beta features that other
 * clients (Claude Code) send. Kept as a defensive filter so a future Pi version
 * or a `models.json` proxy in front of Loki cannot produce a 400:
 *
 *   context_management -> server-side context editing (beta context-management-2025-06-27)
 *   mcp_servers        -> MCP connector (beta mcp-client-2025-04-04)
 */
export const DROP_FIELDS = new Set(
	(process.env.LOKI_DROP_FIELDS || "context_management,mcp_servers")
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean),
);

// ---------------------------------------------------------------- Pricing

/** 1 CopilotCredit in USD, used to convert Loki billing into Pi's per-1M-token cost. */
export const CREDIT_TO_USD = Number.parseFloat(process.env.LOKI_CREDIT_USD || "0.01");
