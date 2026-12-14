/**
 * Microsoft Entra token acquisition.
 *
 * Authentication order: Windows WAM Broker -> Browser Loopback PKCE -> Device Code Flow.
 *
 * Auth calls run in `wam-helper.mjs`, a short-lived Node child process started
 * with pi's own runtime (`process.execPath`) and `windowsHide: true`. The MSAL
 * native runtime keeps the event loop alive after use, so running it in-process
 * would stop one-shot commands such as `pi -p` from exiting.
 */

import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AUTHORITY, CLIENT_ID, LOKI_RESOURCE } from "./config.ts";

const execFileAsync = promisify(execFile);
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "wam-helper.mjs");
const EVENT_PREFIX = "__LOKI_AUTH_EVENT__";

/** Token acquisition modes. `interactive_only` always shows an account selector. */
export type WamMode = "silent" | "interactive" | "interactive_only" | "browser" | "device_code";
export type AuthMethod = "wam" | "browser" | "device_code";

export type AuthPromptEvent =
	| { type: "browser_url"; url: string }
	| { type: "device_code"; verificationUri: string; userCode: string; message: string }
	| { type: "fallback"; from: string; to: string; reason: string };

export interface WamToken {
	accessToken: string;
	/** Unix seconds. */
	expiresAt: number;
	account: string;
	authMethod?: AuthMethod;
}

export interface AcquireWamOptions {
	signal?: AbortSignal;
	preferredMethod?: AuthMethod;
	onPrompt?: (event: AuthPromptEvent) => void;
}

export function getMsalCachePath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	return join(agentDir, "loki-msal-cache.json");
}

/** Run the auth helper and return its parsed JSON line, streaming live prompt events. */
function runHelper(
	args: readonly string[],
	timeoutMs: number,
	options?: AcquireWamOptions,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [HELPER, ...args], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				LOKI_CLIENT_ID: CLIENT_ID,
				LOKI_RESOURCE: LOKI_RESOURCE,
				LOKI_AUTHORITY: AUTHORITY,
				LOKI_MSAL_CACHE_PATH: getMsalCachePath(),
				...(options?.preferredMethod ? { LOKI_PREFERRED_METHOD: options.preferredMethod } : {}),
			},
		});

		let stdout = "";
		let stderr = "";
		let stderrBuf = "";
		let settled = false;

		const done = (err: Error | null, value?: Record<string, unknown>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			if (err) reject(err);
			else resolve(value!);
		};

		const onAbort = () => {
			child.kill();
			done(new Error("Authentication aborted."));
		};
		if (options?.signal?.aborted) {
			child.kill();
			done(new Error("Authentication aborted."));
			return;
		}
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			child.kill();
			done(new Error("Authentication timed out."));
		}, timeoutMs);
		timer.unref?.();

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderrBuf += chunk.toString("utf8");
			const lines = stderrBuf.split(/\r?\n/);
			stderrBuf = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith(EVENT_PREFIX)) {
					try {
						options?.onPrompt?.(JSON.parse(line.slice(EVENT_PREFIX.length)) as AuthPromptEvent);
					} catch {}
				} else if (line) {
					stderr += `${line}\n`;
				}
			}
		});
		child.on("error", (err) => done(err));
		child.on("close", () => {
			if (stderrBuf.startsWith(EVENT_PREFIX)) {
				try {
					options?.onPrompt?.(JSON.parse(stderrBuf.slice(EVENT_PREFIX.length)) as AuthPromptEvent);
				} catch {}
			} else if (stderrBuf) {
				stderr += stderrBuf;
			}
			const lastLine = stdout.trim().split(/\r?\n/).pop()?.trim();
			if (!lastLine) {
				done(new Error(`Empty output from the auth helper. ${stderr}`.trim()));
				return;
			}
			try {
				done(null, JSON.parse(lastLine) as Record<string, unknown>);
			} catch {
				done(new Error(`Invalid JSON output from the auth helper. ${stderr}`.trim()));
			}
		});
	});
}

/**
 * Process-lifetime token cache. Pi refreshes OAuth credentials through
 * `refresh()` shortly before expiry; this only avoids spawning the helper for
 * calls that happen while a valid token is already in hand.
 */
let cachedToken: WamToken | null = null;
const REFRESH_SKEW_MS = 5 * 60 * 1000;

function parseAuthMethod(value: unknown): AuthMethod | undefined {
	if (value === "wam" || value === "browser" || value === "device_code") return value;
	return undefined;
}

export async function acquireWamToken(
	mode: WamMode,
	loginHint?: string,
	signalOrOptions?: AbortSignal | AcquireWamOptions,
): Promise<WamToken> {
	const options: AcquireWamOptions =
		signalOrOptions && "aborted" in signalOrOptions ? { signal: signalOrOptions } : signalOrOptions || {};

	if (
		mode === "silent" &&
		cachedToken &&
		Date.now() + REFRESH_SKEW_MS < cachedToken.expiresAt * 1000 &&
		(!loginHint || cachedToken.account.toLowerCase() === loginHint.toLowerCase())
	) {
		return cachedToken;
	}

	const timeoutMs = mode === "silent" ? 25_000 : mode === "device_code" ? 300_000 : 180_000;
	const parsed = await runHelper([mode, loginHint || ""], timeoutMs, options);
	const accessToken = parsed.access_token;
	const expiresAt = parsed.exp;
	if (typeof parsed.error === "string" || typeof accessToken !== "string" || typeof expiresAt !== "number") {
		throw new Error(typeof parsed.error === "string" ? parsed.error : "Invalid response from the auth helper");
	}

	cachedToken = {
		accessToken,
		expiresAt,
		account: typeof parsed.account === "string" ? parsed.account : loginHint || "m365-user",
		authMethod: parseAuthMethod(parsed.auth_method) || options.preferredMethod,
	};
	return cachedToken;
}

/** Usernames of accounts known to WAM or the local MSAL cache. Returns `[]` on any failure. */
export async function listCachedAccounts(signal?: AbortSignal): Promise<string[]> {
	try {
		const parsed = await runHelper(["accounts", ""], 15_000, { signal });
		return Array.isArray(parsed.accounts) ? (parsed.accounts as string[]) : [];
	} catch {
		return [];
	}
}

/** Current Windows user's UPN, or `LOKI_LOGIN_HINT` when set. */
export async function detectWindowsUpn(signal?: AbortSignal): Promise<string | undefined> {
	if (process.env.LOKI_LOGIN_HINT) return process.env.LOKI_LOGIN_HINT.trim();
	if (process.platform !== "win32") return undefined;
	const whoami = join(process.env.SystemRoot || "C:\\Windows", "System32", "whoami.exe");
	try {
		const { stdout } = await execFileAsync(whoami, ["/upn"], { windowsHide: true, timeout: 5_000, signal });
		const upn = stdout.trim();
		if (upn.includes("@")) return upn;
	} catch {
		// Not domain-joined, or whoami unavailable.
	}
	return undefined;
}
