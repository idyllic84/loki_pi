/**
 * Static configuration and shared constants.
 *
 * The upstream endpoint is hardcoded on purpose. To point the provider somewhere
 * else, use `models.json` instead of an environment variable:
 *
 *   { "providers": { "loki": { "baseUrl": "https://my-proxy.example.com/llmapi" } } }
 *
 * Pi composes that layer on top of the registered provider, so it overrides the
 * provider `baseUrl` and every model's `baseUrl`, including models discovered
 * later by `fetchModels` (they receive it through `context.baseUrl`).
 */

export const LOKI_PROVIDER_ID = "loki";
export const LOKI_PROVIDER_NAME = "Microsoft Entra";

export const PROD_UPSTREAM = "https://loki.delve.office.com/api/v1/llmapi";
export const MSIT_UPSTREAM = "https://msit.loki.delve.office.com/api/v1/llmapi";
export const DF_UPSTREAM = "https://df.loki.delve.office.com/api/v1/llmapi";

/** Loki default upstream endpoint. Override via `models.json` `providers.loki.baseUrl` or `/loki-endpoint`. */
export const UPSTREAM = PROD_UPSTREAM;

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
