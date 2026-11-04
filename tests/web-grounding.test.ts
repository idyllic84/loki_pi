import assert from "node:assert/strict";
import test from "node:test";
import type { McpServerConfig } from "@earendil-works/pi-coding-agent";
import { DF_UPSTREAM, LOKI_API_VERSION, MSIT_UPSTREAM, PROD_UPSTREAM } from "../config.ts";
import { createWebGroundingConfig, registerWebGrounding, registerWebGroundingDefaults, WEB_GROUNDING_SERVER } from "../web-grounding.ts";
import { fetchLokiQuota, formatLokiQuota, LOKI_QUOTA_API_VERSION } from "../quota.ts";

// No real credentials, WAM calls or HTTP requests.
test("WebGrounding follows each ring and reuses live provider authentication", () => {
	for (const base of [PROD_UPSTREAM, MSIT_UPSTREAM, DF_UPSTREAM, "https://proxy.example/llmapi///"]) {
		const config = createWebGroundingConfig(base);
		assert.ok("url" in config);
		assert.equal(config.url, `${base.replace(/\/+$/, "")}/tools/web/mcp`);
		assert.deepEqual(config.auth, { provider: "loki" });
		assert.equal(config.headers?.["X-Llm-Api-Version"], LOKI_API_VERSION);
		assert.equal(config.headers?.["X-ClientScenario"], "Code");
		assert.ok(!Object.keys(config.headers || {}).some((name) => name.toLowerCase() === "authorization"));
		assert.equal(config.exposure, "hidden");
		assert.deepEqual(config.toolExposure, { web: "direct", browse: "direct" });
	}
});

test("offline mode registers a disabled server without acquiring credentials", () => {
	const previous = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	try {
		assert.equal(createWebGroundingConfig(PROD_UPSTREAM).enabled, false);
	} finally {
		if (previous === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previous;
	}
});

test("provider tokens cannot be sent to insecure remote or ambiguous base URLs", () => {
	for (const base of ["http://proxy.example/api", "https://user:pass@example.com/api", "https://example.com/api?key=value", "https://example.com/api#fragment"]) {
		assert.throws(() => createWebGroundingConfig(base), /HTTPS base URL/);
	}
	assert.ok("url" in createWebGroundingConfig("http://127.0.0.1:4142/llmapi"));
});

test("re-registration replaces the endpoint; failure withdraws the previous server", (t) => {
	const servers = new Map<string, McpServerConfig>();
	const pi = {
		registerMcpServer: (name: string, config: McpServerConfig) => { servers.set(name, config); },
		unregisterMcpServer: (name: string) => { servers.delete(name); },
	};
	registerWebGrounding(pi, PROD_UPSTREAM);
	registerWebGrounding(pi, DF_UPSTREAM);
	const config = servers.get(WEB_GROUNDING_SERVER);
	assert.ok(config && "url" in config);
	assert.equal(config.url, `${DF_UPSTREAM}/tools/web/mcp`);
	const warnings: string[] = [];
	t.mock.method(console, "error", (message: string) => warnings.push(message));
	registerWebGrounding(pi, "http://remote.example/api");
	assert.equal(servers.size, 0);
	assert.match(warnings[0], /WebGrounding not registered/);
});

test("tool_call hook injects default language and region for mcp__loki_web__web when omitted", () => {
	let handler: ((event: any) => void) | undefined;
	registerWebGroundingDefaults({
		on: (event: string, fn: (event: any) => void) => {
			if (event === "tool_call") handler = fn;
			return () => {};
		},
	} as any);
	assert.ok(handler);
	const input: Record<string, unknown> = { query: "test query" };
	handler({ toolName: "mcp__loki_web__web", input });
	assert.equal(input.language, "en");
	assert.equal(input.region, "US");

	const custom: Record<string, unknown> = { query: "test", language: "zh", region: "CN" };
	handler({ toolName: "mcp__loki_web__web", input: custom });
	assert.equal(custom.language, "zh");
	assert.equal(custom.region, "CN");
});

test("fetchLokiQuota requests GET /quota with API version 2026-09-28 and formats cloud output", async (t) => {
	let calledUrl = "";
	let calledHeaders: Record<string, string> = {};
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calledUrl = url;
		calledHeaders = init.headers as Record<string, string>;
		return new Response(
			JSON.stringify({
				quotaSnapshots: {
					enterprise: {
						source: "enterprise",
						service: "CopilotCode",
						accessState: "allowed",
						capacityState: "available",
						hasQuota: true,
						availableQuantity: -1,
						entitledQuantity: -1,
						usageState: "available",
						usageUnit: "ai_credits",
						usageScope: "user",
						consumedQuantity: 12148.05,
						usageQueriedAt: "2026-11-02T10:47:16.9046911+00:00",
						usageCycleStart: "2026-11-01T00:00:00+00:00",
						usageResetOn: "2026-12-01T00:00:00+00:00",
					},
				},
			}),
		);
	});

	const snapshots = await fetchLokiQuota("TEST-TOKEN", PROD_UPSTREAM);
	assert.equal(calledUrl, `${PROD_UPSTREAM}/quota`);
	assert.equal(calledHeaders.Authorization, "Bearer TEST-TOKEN");
	assert.equal(calledHeaders["X-Llm-Api-Version"], LOKI_QUOTA_API_VERSION);
	const formatted = formatLokiQuota(snapshots, PROD_UPSTREAM);
	assert.match(formatted, /12,148\.05 ai_credits \(~\$121\.48\)/);
	assert.match(formatted, /Limit\s+: Unlimited \(available: Unlimited\)/);
	assert.match(formatted, /2026-11-01T00:00:00Z -> 2026-12-01T00:00:00Z/);
});
