import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ExtensionCommandContext, McpServerConfig } from "@earendil-works/pi-coding-agent";
import { fetchLokiModels } from "../catalog.ts";
import { DF_UPSTREAM, MSIT_UPSTREAM, PROD_UPSTREAM, normalizeLokiEndpoint } from "../config.ts";

const endpoint = "https://catalog.example.test/llmapi";
const credential = { type: "oauth" as const, access: "TEST-NOT-A-REAL-TOKEN", refresh: "wam:test@example.test", expires: Date.now() + 86400_000 };
function entry(id: string) {
	return { id, name: id, supported_endpoints: ["/v1/messages"], capabilities: {
		limits: { max_context_window_tokens: 1_000_000, max_output_tokens: 64000 },
		supports: { reasoning_effort: ["low", "medium", "high"] },
	} };
}
function context(extra: any = {}) {
	return { credential, allowNetwork: true, baseUrl: endpoint, signal: AbortSignal.timeout(5000),
		publish: async ({ update }: any) => { update?.(); return true; }, ...extra };
}

// All HTTP responses are mocked. No Microsoft requests, broker calls or real
// credentials are used by this suite.
test("fetch uses the configured provider /models endpoint and accepts newly discovered IDs", async (t) => {
	let calls = 0;
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		calls++;
		assert.equal(url, endpoint + "/models");
		assert.equal((init.headers as any).Authorization, "Bearer TEST-NOT-A-REAL-TOKEN");
		assert.equal((init.headers as any)["X-Llm-Api-Version"], "2026-10-21");
		return new Response(JSON.stringify({ data: [entry("claude-future-test-model")] }));
	});
	const result = await fetchLokiModels(context());
	assert.equal(calls, 1);
	assert.deepEqual(result.map((model) => model.id), ["claude-future-test-model"]);
	assert.ok(result.every((model) => model.baseUrl === endpoint));
	// Display names come from the catalog verbatim, without a provider suffix.
	assert.deepEqual(result.map((model) => model.name), ["claude-future-test-model"]);
});

test("empty and unsupported-only catalogs remain empty, never replaced by baseline", async (t) => {
	let payload: any = { data: [] };
	t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(payload)));
	assert.deepEqual(await fetchLokiModels(context()), []);
	payload = { data: [{ id: "unsupported-image-model", supported_endpoints: ["/images"] }] };
	assert.deepEqual(await fetchLokiModels(context()), []);
});

test("missing authentication is explicit and cannot trigger a broker/static fallback", async (t) => {
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not call HTTP"); });
	await assert.rejects(fetchLokiModels(context({ credential: undefined })), /Run \/login loki/);
	assert.equal(fetch.mock.callCount(), 0);
});

test("HTTP and malformed responses fail explicitly without logging full server payloads", async (t) => {
	let response = new Response("PRIVATE-SERVER-DETAILS", { status: 403 });
	t.mock.method(globalThis, "fetch", async () => response);
	await assert.rejects(fetchLokiModels(context()), (error: any) => {
		assert.match(error.message, /HTTP 403/);
		assert.doesNotMatch(error.message, /PRIVATE-SERVER-DETAILS/);
		return true;
	});
	response = new Response(JSON.stringify({ unrelated: [] }));
	await assert.rejects(fetchLokiModels(context()), /Invalid Loki \/models response/);
});

const sdk = process.env.PI_TEST_SDK;
let extensionPromise: Promise<any> | undefined;
async function extension() {
	if (!extensionPromise) {
		const require = createRequire(join(sdk!, "package.json"));
		const { createJiti } = require("jiti");
		const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
			"@earendil-works/pi-ai/compat": join(sdk!, "../ai/dist/compat.js"),
			"@earendil-works/pi-ai": join(sdk!, "../ai/dist/compat.js"),
			"@earendil-works/pi-coding-agent": join(sdk!, "dist/index.js"),
		} });
		extensionPromise = jiti.import(new URL("../index.ts", import.meta.url).href);
	}
	return extensionPromise;
}

test("provider starts empty, ignores stored snapshots and never persists model lists", { skip: !sdk }, async (t) => {
	const { createLokiProvider } = await extension();
	const provider = createLokiProvider(endpoint);
	const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("offline: no HTTP"); });
	assert.deepEqual(provider.getModels(), []);
	const publications: any[] = [];
	await provider.refreshModels(context({ allowNetwork: false, stored: { models: [{ id: "stale-opus-5.5", provider: "loki", baseUrl: endpoint }] },
		publish: async (publication: any) => { publications.push(publication); publication.update?.(); return true; },
	}));
	assert.equal(fetch.mock.callCount(), 0);
	assert.deepEqual(provider.getModels(), []);
	assert.equal(publications[0].persist, null); // only Loki's old cache entry is removed
});

test("every live refresh makes a new request and replaces additions, removals and empty results", { skip: !sdk }, async (t) => {
	const { createLokiProvider } = await extension();
	const provider = createLokiProvider(endpoint);
	let data = [entry("model-a"), entry("model-b")];
	const fetch = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data })));
	await provider.refreshModels(context());
	assert.deepEqual(provider.getModels().map((m: any) => m.id), ["model-a", "model-b"]);
	data = [entry("model-b")];
	await provider.refreshModels(context());
	assert.deepEqual(provider.getModels().map((m: any) => m.id), ["model-b"]);
	data = [];
	await provider.refreshModels(context());
	assert.deepEqual(provider.getModels(), []);
	assert.equal(fetch.mock.callCount(), 3);
});

test("a failed live refresh clears the previous in-memory catalog", { skip: !sdk }, async (t) => {
	const { createLokiProvider } = await extension();
	const provider = createLokiProvider(endpoint);
	let fail = false;
	t.mock.method(globalThis, "fetch", async () => fail
		? new Response("not allowed", { status: 403 })
		: new Response(JSON.stringify({ data: [entry("model-a")] })));
	await provider.refreshModels(context());
	assert.equal(provider.getModels().length, 1);
	fail = true;
	await assert.rejects(provider.refreshModels(context()), /HTTP 403/);
	assert.deepEqual(provider.getModels(), []);
});

test("startup awaits /models before registering provider; cache-only phase cannot overwrite it", { skip: !sdk }, async (t) => {
	const ext = await extension();
	const dir = mkdtempSync(join(tmpdir(), "pi-loki-live-only-"));
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	const oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.PI_OFFLINE;
	try {
		writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { loki: { baseUrl: endpoint } } }));
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ loki: credential }));
		let requests = 0;
		t.mock.method(globalThis, "fetch", async (url: string) => {
			assert.equal(url, endpoint + "/models");
			requests++;
			return new Response(JSON.stringify({ data: [entry("live-only-model")] }));
		});
		const providers: any[] = [];
		const pi = { registerProvider: (provider: any) => {
			assert.deepEqual(provider.getModels().map((model: any) => model.id), ["live-only-model"]);
			providers.push(provider);
		}, registerCommand: () => {}, registerMcpServer: () => {}, unregisterMcpServer: () => {}, on: () => () => {} };
		await ext.default(pi);
		await ext.default(pi); // reload makes another request, not a cache read
		assert.equal(requests, 2);
		const provider = providers.at(-1);
		await provider.refreshModels(context({ allowNetwork: false, stored: { models: [{ id: "old-cached-model" }] } }));
		assert.deepEqual(provider.getModels().map((model: any) => model.id), ["live-only-model"]);
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startup registers provider-authenticated MCP; endpoint changes replace it even before login", { skip: !sdk }, async (t) => {
	const ext = await extension();
	const dir = mkdtempSync(join(tmpdir(), "pi-loki-grounding-"));
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	const oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	try {
		t.mock.method(globalThis, "fetch", async () => { throw new Error("must not call HTTP"); });
		t.mock.method(console, "error", () => {});
		const servers = new Map<string, McpServerConfig>();
		const commands = new Map<string, { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }>();
		await ext.default({
			registerProvider: () => {},
			registerMcpServer: (name: string, config: McpServerConfig) => { servers.set(name, config); },
			unregisterMcpServer: (name: string) => { servers.delete(name); },
			registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }) => { commands.set(name, command); },
			on: () => () => {},
		});
		const startup = servers.get("loki-web");
		assert.ok(startup && "url" in startup);
		assert.equal(startup.enabled, false);
		assert.deepEqual(startup.auth, { provider: "loki" });
		delete process.env.PI_OFFLINE;
		const ctx = { modelRegistry: { getProviderAuth: async () => undefined }, ui: { notify: () => {} } } as unknown as ExtensionCommandContext;
		const command = commands.get("loki-endpoint");
		assert.ok(command);
		for (const ring of ["msit", "df", "prod"]) {
			await command.handler(ring, ctx);
			const config = servers.get("loki-web");
			assert.ok(config && "url" in config);
			const prefix = ring === "prod" ? "" : `${ring}.`;
			assert.equal(config.url, `https://${prefix}loki.delve.office.com/api/v1/llmapi/tools/web/mcp`);
			assert.equal(config.enabled, true);
		}
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startup without auth or in offline mode keeps login/endpoint commands but no model fallback", { skip: !sdk }, async (t) => {
	const ext = await extension();
	const dir = mkdtempSync(join(tmpdir(), "pi-loki-no-catalog-"));
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	const oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.PI_OFFLINE;
	try {
		const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not call HTTP"); });
		const warnings: string[] = [];
		t.mock.method(console, "error", (message: string) => warnings.push(message));
		const providers: any[] = [];
		const commands: string[] = [];
		const pi = { registerProvider: (provider: any) => providers.push(provider),
			registerCommand: (name: string) => commands.push(name),
			registerMcpServer: () => {}, unregisterMcpServer: () => {}, on: () => () => {} };
		await ext.default(pi);
		assert.match(warnings[0], /Run \/login loki/);
		assert.deepEqual(providers[0].getModels(), []);
		assert.ok(commands.includes("loki-endpoint"));
		writeFileSync(join(dir, "auth.json"), JSON.stringify({ loki: credential }));
		process.env.PI_OFFLINE = "1";
		await ext.default(pi);
		assert.match(warnings[1], /PI_OFFLINE/);
		assert.deepEqual(providers[1].getModels(), []);
		assert.equal(fetch.mock.callCount(), 0);
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("/loki-endpoint immediately rebinds the active Loki session model to the new baseUrl", { skip: !sdk }, async (t) => {
	const ext = await extension();
	const dir = mkdtempSync(join(tmpdir(), "pi-loki-rebind-"));
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	const oldOffline = process.env.PI_OFFLINE;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "1";
	try {
		const commands = new Map<string, { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }>();
		let activeModel: any = {
			id: "claude-opus-5.5",
			provider: "loki",
			baseUrl: "https://loki.delve.office.com/api/v1/llmapi",
		};
		let latestProvider: any;
		let providerRegistrations = 0;
		const notifications: Array<{ text: string; level: string }> = [];
		await ext.default({
			registerProvider: (p: any) => { latestProvider = p; providerRegistrations++; },
			registerMcpServer: () => {},
			unregisterMcpServer: () => {},
			registerCommand: (name: string, command: { handler(args: string, ctx: ExtensionCommandContext): Promise<void> }) => {
				commands.set(name, command);
			},
			setModel: async (next: any) => {
				activeModel = next;
				return true;
			},
			on: () => () => {},
		});
		assert.equal(providerRegistrations, 1);
		delete process.env.PI_OFFLINE;
		let expectedFetchUrl = "https://msit.loki.delve.office.com/api/v1/llmapi/models";
		t.mock.method(globalThis, "fetch", async (url: string) => {
			assert.equal(url, expectedFetchUrl);
			return new Response(JSON.stringify({ data: [entry("claude-opus-5.5")] }));
		});
		const ctx = {
			get model() { return activeModel; },
			modelRegistry: {
				getProviderAuth: async () => credential,
				refresh: async ({ signal }: any) => {
					await latestProvider.refreshModels({
						credential,
						baseUrl: latestProvider.baseUrl,
						allowNetwork: true,
						force: true,
						signal,
						publish: async ({ update }: any) => { update?.(); return true; },
					});
					return { aborted: false, errors: new Map() };
				},
				getModelsOfType: () => latestProvider.getModels(),
			},
			ui: { notify: (text: string, level: string) => notifications.push({ text, level }) },
		} as unknown as ExtensionCommandContext;

		writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { loki: { baseUrl: "https://df.loki.delve.office.com/api/v1/llmapi" } } }));
		await commands.get("loki-endpoint")!.handler("msit", ctx);
		assert.equal(providerRegistrations, 1, "Endpoint switch updates the single registered provider in place without re-registering.");
		assert.equal(latestProvider.baseUrl, MSIT_UPSTREAM);
		assert.equal(activeModel.baseUrl, MSIT_UPSTREAM);
		assert.equal(existsSync(join(dir, "loki.json")), true);
		const cleanedModelsJson = JSON.parse(readFileSync(join(dir, "models.json"), "utf8"));
		assert.equal(cleanedModelsJson.providers?.loki, undefined, "Legacy models.json overlay must be removed so wrapLokiStreams (X-ConversationId) is never bypassed.");

		// Insecure remote HTTP must be rejected without changing the active endpoint
		await commands.get("loki-endpoint")!.handler("http://insecure.example.com/llmapi", ctx);
		assert.equal(latestProvider.baseUrl, MSIT_UPSTREAM);
		assert.equal(notifications.at(-1)?.level, "error");

		// Switching back to default `prod` removes `loki.json` cleanly
		expectedFetchUrl = "https://loki.delve.office.com/api/v1/llmapi/models";
		await commands.get("loki-endpoint")!.handler("prod", ctx);
		assert.equal(latestProvider.baseUrl, PROD_UPSTREAM);
		assert.equal(activeModel.baseUrl, PROD_UPSTREAM);
		assert.equal(existsSync(join(dir, "loki.json")), false);
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		if (oldOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = oldOffline;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("normalizeLokiEndpoint resolves aliases and rejects insecure or credentialed URLs", () => {
	assert.equal(normalizeLokiEndpoint("prod"), PROD_UPSTREAM);
	assert.equal(normalizeLokiEndpoint("msit"), MSIT_UPSTREAM);
	assert.equal(normalizeLokiEndpoint("df"), DF_UPSTREAM);
	assert.equal(normalizeLokiEndpoint("https://custom.example.com/v1/llmapi/"), "https://custom.example.com/v1/llmapi");
	assert.equal(normalizeLokiEndpoint("http://127.0.0.1:8787/llmapi/"), "http://127.0.0.1:8787/llmapi");
	assert.throws(() => normalizeLokiEndpoint("http://remote.example.com/llmapi"), /HTTPS/);
	assert.throws(() => normalizeLokiEndpoint("https://user:pass@custom.example.com/llmapi"), /credentials/);
	assert.throws(() => normalizeLokiEndpoint("https://custom.example.com/llmapi?foo=1"), /query/);
});

test("wrapLokiStreams appends server request-id / correlation headers on error and logs to loki-errors.log", async () => {
	const piSdkDir = process.env.PI_TEST_SDK;
	if (!piSdkDir) return;
	const { createJiti } = createRequire(join(piSdkDir, "package.json"))("jiti");
	const jiti = createJiti(import.meta.url, {
		alias: {
			"@earendil-works/pi-ai/compat": join(piSdkDir, "../ai/dist/compat.js"),
			"@earendil-works/pi-ai": join(piSdkDir, "../ai/dist/index.js"),
			"@earendil-works/pi-coding-agent": join(piSdkDir, "dist/index.js"),
		},
	});
	const { wrapLokiStreams } = await jiti.import("../streams.ts");
	const dir = mkdtempSync(join(tmpdir(), "loki-pi-trace-"));
	const oldDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const fakeInner = {
			stream: (_model: any, _ctx: any, options: any) => {
				return (async function* () {
					await options?.onResponse?.(
						{
							status: 403,
							headers: {
								"request-id": "pi-req-1111",
								"x-correlationid": "pi-corr-2222",
								"ms-cv": "pi-cv.3",
							},
						},
						_model,
					);
					yield {
						type: "error",
						reason: "error",
						error: {
							role: "assistant",
							content: [],
							api: "anthropic-messages",
							provider: "loki",
							model: "claude-opus-5.5",
							usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
							stopReason: "error",
							errorMessage: '403 {"error":{"code":"model_not_allowed"}}',
							timestamp: Date.now(),
						},
					};
				})() as any;
			},
			streamSimple: (...args: any[]) => (fakeInner.stream as any)(...args),
		};
		const wrapped = wrapLokiStreams(fakeInner);
		const model: any = { id: "claude-opus-5.5", api: "anthropic-messages", provider: "loki", baseUrl: PROD_UPSTREAM };
		const stream = wrapped.stream(model, { messages: [] } as any, { sessionId: "sess-pi-9999" });
		const finalMsg = await stream.result();
		assert.match(finalMsg.errorMessage || "", /request-id=pi-req-1111/);
		assert.match(finalMsg.errorMessage || "", /x-correlationid=pi-corr-2222/);
		assert.match(finalMsg.errorMessage || "", /ms-cv=pi-cv\.3/);
		assert.match(finalMsg.errorMessage || "", /conversation-id=sess-pi-9999/);

		const logFile = join(dir, "loki-errors.log");
		assert.equal(existsSync(logFile), true);
		const row = JSON.parse(readFileSync(logFile, "utf8").trim());
		assert.equal(row.status, 403);
		assert.equal(row.requestId, "pi-req-1111");
		assert.equal(row.correlationId, "pi-corr-2222");
		assert.equal(row.msCv, "pi-cv.3");
		assert.equal(row.conversationId, "sess-pi-9999");
		assert.equal(row.model, "claude-opus-5.5");
	} finally {
		if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldDir;
		rmSync(dir, { recursive: true, force: true });
	}
});
