/**
 * Microsoft Entra (Loki) provider for the Pi Coding Agent.
 *
 * Gives pi access to the Loki LLM API with a corporate M365 identity — the same
 * link GitHub Copilot CLI uses after choosing "Your organization (Microsoft Entra)".
 * Tokens are acquired in-process from the Windows WAM broker, and both the
 * Claude (`/v1/messages`) and OpenAI (`/responses`) models Loki serves are exposed.
 *
 * Modules:
 *   config.ts    constants, endpoint, request headers, dropped fields
 *   wam.ts       Windows WAM token acquisition through msal-node
 *   auth.ts      `/login` Entra SSO flow and silent refresh
 *   catalog.ts   live `GET /models` discovery (no static or cached catalog)
 *   sanitize.ts  Anthropic request-body rewriting for Loki
 *   streams.ts   wrappers around pi's built-in API implementations
 *   quota.ts     live cloud quota/usage query from Loki `GET /quota`
 *   web-grounding.ts  provider-authenticated web search and browsing MCP
 *
 * Install:
 *   npm install            (local-path installs only)
 *   pi install <path-to-this-directory>
 *   /login   ->  Sign in with an account  ->  Microsoft Entra
 *
 * See README.md for configuration and verified upstream behavior.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createProvider, type Credential, type Model, type Provider } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, openAICompletionsApi, openAIResponsesApi } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, type ExtensionCommandContext, getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent";
import { lokiEntraOAuth } from "./auth.ts";
import { fetchLokiModels } from "./catalog.ts";
import {
	DF_UPSTREAM,
	LOKI_HEADERS,
	LOKI_PROVIDER_ID,
	LOKI_PROVIDER_NAME,
	type LokiApi,
	MSIT_UPSTREAM,
	PROD_UPSTREAM,
	UPSTREAM,
} from "./config.ts";
import { wrapLokiStreams } from "./streams.ts";
import { fetchLokiQuota, formatLokiQuota } from "./quota.ts";
import { registerWebGrounding, registerWebGroundingDefaults } from "./web-grounding.ts";

export { fetchLokiModels } from "./catalog.ts";
export { DF_UPSTREAM, LOKI_PROVIDER_ID, LOKI_PROVIDER_NAME, MSIT_UPSTREAM, PROD_UPSTREAM } from "./config.ts";
export { fetchLokiQuota, formatLokiQuota, LOKI_QUOTA_API_VERSION } from "./quota.ts";
export { sanitizeLokiAnthropicPayload } from "./sanitize.ts";

function getLokiConfigPath(): string {
	return join(getAgentDir(), "loki.json");
}

function getModelsJsonPath(): string {
	return join(getAgentDir(), "models.json");
}

/**
 * Read the configured Loki endpoint from `~/.pi/agent/loki.json`, falling back
 * to `providers.loki.baseUrl` in `~/.pi/agent/models.json` if present.
 */
export function getConfiguredLokiEndpoint(): string {
	const lokiPath = getLokiConfigPath();
	if (existsSync(lokiPath)) {
		try {
			const raw = JSON.parse(readFileSync(lokiPath, "utf8")) as { endpoint?: string };
			const saved = raw?.endpoint?.trim();
			if (saved) return saved.replace(/\/+$/, "");
		} catch {
			// fall through to models.json / default
		}
	}
	const path = getModelsJsonPath();
	if (!existsSync(path)) return UPSTREAM;
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as {
			providers?: Record<string, { baseUrl?: string }>;
		};
		const custom = raw.providers?.[LOKI_PROVIDER_ID]?.baseUrl?.trim();
		return custom ? custom.replace(/\/+$/, "") : UPSTREAM;
	} catch {
		return UPSTREAM;
	}
}

/**
 * Migrate and remove legacy `{ providers: { loki: { baseUrl } } }` entries
 * written to `models.json` by earlier versions so Pi's `ModelRuntime` does not
 * wrap the native Loki provider in a `models.json` overlay (which caches startup
 * `baseUrl` and bypasses `wrapLokiStreams` whenever `liveModels` is empty).
 */
function migrateLegacyModelsJsonEndpoint(): void {
	const path = getModelsJsonPath();
	if (!existsSync(path)) return;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
		const doc = parsed as Record<string, unknown>;
		const providers = doc.providers;
		if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;
		const lokiEntry = (providers as Record<string, unknown>)[LOKI_PROVIDER_ID];
		if (!lokiEntry || typeof lokiEntry !== "object" || Array.isArray(lokiEntry)) return;
		const keys = Object.keys(lokiEntry as Record<string, unknown>);
		if (keys.length === 1 && keys[0] === "baseUrl") {
			const legacyUrl = String((lokiEntry as { baseUrl?: unknown }).baseUrl ?? "").trim();
			const lokiPath = getLokiConfigPath();
			if (legacyUrl && !existsSync(lokiPath)) {
				mkdirSync(dirname(lokiPath), { recursive: true });
				writeFileSync(lokiPath, `${JSON.stringify({ endpoint: legacyUrl.replace(/\/+$/, "") }, null, 2)}\n`, "utf8");
			}
			const nextProviders = { ...(providers as Record<string, unknown>) };
			delete nextProviders[LOKI_PROVIDER_ID];
			doc.providers = nextProviders;
			writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
		}
	} catch {
		// leave user's models.json untouched if unreadable
	}
}

/** Persist the selected Loki endpoint into `~/.pi/agent/loki.json`. */
export function saveConfiguredLokiEndpoint(baseUrl: string): string {
	const normalized = baseUrl.trim().replace(/\/+$/, "");
	const lokiPath = getLokiConfigPath();
	mkdirSync(dirname(lokiPath), { recursive: true });
	writeFileSync(lokiPath, `${JSON.stringify({ endpoint: normalized }, null, 2)}\n`, "utf8");
	migrateLegacyModelsJsonEndpoint();
	return normalized;
}

export function createLokiProvider(initialEndpoint?: string): Provider<LokiApi> {
	const activeEndpoint = (initialEndpoint || getConfiguredLokiEndpoint()).replace(/\/+$/, "");
	let liveModels: readonly Model<LokiApi>[] = [];
	const base = createProvider<LokiApi>({
		id: LOKI_PROVIDER_ID,
		name: LOKI_PROVIDER_NAME,
		baseUrl: activeEndpoint,
		headers: LOKI_HEADERS,
		auth: { oauth: lokiEntraOAuth },
		models: [],
		api: {
			"anthropic-messages": wrapLokiStreams(anthropicMessagesApi()),
			"openai-responses": wrapLokiStreams(openAIResponsesApi()),
			"openai-completions": wrapLokiStreams(openAICompletionsApi()),
		},
	});

	return {
		...base,
		getModels: () => liveModels,
		getAllModels: () => liveModels,
		refreshModels: async (context) => {
			if (!context.allowNetwork) {
				// Pi runs cache-only refresh phases at startup. Never restore their
				// stored models; remove only Loki's old snapshot, not other providers'.
				if (context.stored || !context.credential) {
					await context.publish({ persist: null, update: () => {
						if (!context.credential) liveModels = [];
					} });
				}
				return;
			}
			context.signal.throwIfAborted();
			// Clear the previous in-memory list BEFORE attempting the refresh. A
			// failed/aborted request must not present old models as a fresh catalog.
			const published = await context.publish({ persist: null, update: () => { liveModels = []; } });
			if (!published) return;
			const refreshed = await fetchLokiModels({ ...context, baseUrl: context.baseUrl || activeEndpoint });
			context.signal.throwIfAborted();
			await context.publish({ persist: null, update: () => { liveModels = refreshed; } });
		},
	};
}

/**
 * Pi waits for async extension factories before startup model selection and
 * --list-models. Its normal registration refresh is cache-only, so explicitly
 * fetch here as well. WAM has no rotated refresh token: re-acquiring a startup
 * token in memory cannot lose a browser OAuth refresh token.
 */
export async function loadStartupCatalog(
	provider: Provider<LokiApi>,
	credential: Credential | undefined,
	signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<void> {
	if (!credential) throw new Error("Run /login loki to fetch the live model catalog.");
	if (credential.type === "oauth" && credential.expires <= Date.now() + 300_000) {
		credential = await lokiEntraOAuth.refresh(credential, signal);
	}
	await provider.refreshModels!({
		credential,
		baseUrl: provider.baseUrl,
		allowNetwork: true,
		force: true,
		signal,
		publish: async ({ update }) => {
			signal.throwIfAborted();
			update?.();
			return true;
		},
	});
}

async function resolveEndpointArg(arg: string, ctx: ExtensionCommandContext): Promise<string | undefined> {
	const trimmed = arg.trim();
	const low = trimmed.toLowerCase();
	if (low === "prod" || low === "production" || low === "default") return PROD_UPSTREAM;
	if (low === "msit") return MSIT_UPSTREAM;
	if (low === "df" || low === "dogfood" || low === "sdf") return DF_UPSTREAM;
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed.replace(/\/+$/, "");

	const current = getConfiguredLokiEndpoint();
	const options = [
		`Production (${PROD_UPSTREAM})${current === PROD_UPSTREAM ? " [current]" : ""}`,
		`MSIT (${MSIT_UPSTREAM})${current === MSIT_UPSTREAM ? " [current]" : ""}`,
		`Dogfood (${DF_UPSTREAM})${current === DF_UPSTREAM ? " [current]" : ""}`,
		"Custom URL...",
	];
	const choice = await ctx.ui.select(`Current Loki endpoint: ${current}`, options);
	if (!choice) return undefined;
	if (choice.startsWith("Production")) return PROD_UPSTREAM;
	if (choice.startsWith("MSIT")) return MSIT_UPSTREAM;
	if (choice.startsWith("Dogfood")) return DF_UPSTREAM;
	const entered = await ctx.ui.input("Enter Loki baseUrl:", current);
	if (!entered || !entered.trim()) return undefined;
	return entered.trim().replace(/\/+$/, "");
}

export default async function lokiProviderExtension(pi: ExtensionAPI): Promise<void> {
	migrateLegacyModelsJsonEndpoint();
	const provider = createLokiProvider();
	try {
		if (process.env.PI_OFFLINE !== undefined) {
			throw new Error("PI_OFFLINE is set; live-only Loki models are unavailable offline.");
		}
		await loadStartupCatalog(provider, readStoredCredential(LOKI_PROVIDER_ID));
	} catch (error) {
		// Keep /login and /loki-endpoint registered even if auth/network fails.
		const message = error instanceof Error ? error.message : "Unable to fetch GET /models.";
		console.error(`[loki] No live model catalog: ${message}`);
	}
	pi.registerProvider(provider);
	registerWebGrounding(pi, provider.baseUrl || UPSTREAM);
	registerWebGroundingDefaults(pi);

	pi.registerCommand("loki-endpoint", {
		description: "View or switch Loki models and WebGrounding (prod | msit | df | <https://...>)",
		handler: async (args, ctx) => {
			const nextUrl = await resolveEndpointArg(args, ctx);
			if (!nextUrl) return;

			const savedUrl = saveConfiguredLokiEndpoint(nextUrl);
			// Re-register with the new endpoint and refresh live catalog from `<savedUrl>/models`
			pi.registerProvider(createLokiProvider(savedUrl));
			registerWebGrounding(pi, savedUrl);
			if (!await ctx.modelRegistry.getProviderAuth(LOKI_PROVIDER_ID)) {
				ctx.ui.notify(`Loki endpoint saved as ${savedUrl}. Run /login loki to fetch /models.`, "warning");
				return;
			}

			const result = await ctx.modelRegistry.refresh({
				providers: [LOKI_PROVIDER_ID],
				allowNetwork: true,
				force: true,
				signal: AbortSignal.timeout(30_000),
			});
			if (result.aborted) {
				if (ctx.model?.provider === LOKI_PROVIDER_ID) {
					await pi.setModel({ ...ctx.model, baseUrl: savedUrl });
				}
				ctx.ui.notify("Loki endpoint saved, but the live model refresh was aborted or timed out.", "warning");
				return;
			}
			const refreshErr = result.errors.get(LOKI_PROVIDER_ID);
			if (refreshErr) {
				if (ctx.model?.provider === LOKI_PROVIDER_ID) {
					await pi.setModel({ ...ctx.model, baseUrl: savedUrl });
				}
				ctx.ui.notify(
					`Loki endpoint saved as ${savedUrl}, but GET /models failed: ${refreshErr.message}`,
					"warning",
				);
				return;
			}
			const models = ctx.modelRegistry.getModelsOfType("chat", LOKI_PROVIDER_ID);
			// Rebind the active Loki model so its `baseUrl` points at the new endpoint immediately
			// without requiring the user to re-run `/model`.
			if (ctx.model?.provider === LOKI_PROVIDER_ID) {
				const updatedActiveModel = models.find((m) => m.id === ctx.model?.id) ?? { ...ctx.model, baseUrl: savedUrl };
				await pi.setModel(updatedActiveModel);
			}
			ctx.ui.notify(
				`Loki endpoint switched to ${savedUrl} (${models.length} models synced from /models).`,
				"info",
			);
		},
	});

	pi.registerCommand("loki-usage", {
		description: "Query live cloud usage and quota from Loki GET /quota",
		handler: async (_args, ctx) => {
			const token = await ctx.modelRegistry.getApiKeyForProvider(LOKI_PROVIDER_ID);
			if (!token) {
				ctx.ui.notify("Loki is not authenticated. Run /login loki first.", "warning");
				return;
			}
			const baseUrl = getConfiguredLokiEndpoint();
			try {
				const snapshots = await fetchLokiQuota(token, baseUrl, ctx.signal);
				ctx.ui.notify(formatLokiQuota(snapshots, baseUrl), "info");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(message, "error");
			}
		},
	});
}
