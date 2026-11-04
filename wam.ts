/**
 * Windows WAM (Web Account Manager) token acquisition.
 *
 * Tokens come from the Windows broker through `@azure/msal-node` and the native
 * broker plugin in `@azure/msal-node-extensions` — no Python involved. The OS
 * broker owns the token cache, so the extension keeps no cache file of its own.
 *
 * Broker calls run in `wam-helper.mjs`, a short-lived Node child process started
 * with pi's own runtime (`process.execPath`) and `windowsHide: true`. The MSAL
 * native runtime keeps the event loop alive after use, so running it in-process
 * would stop one-shot commands such as `pi -p` from exiting.
 */

import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AUTHORITY, CLIENT_ID, LOKI_RESOURCE } from "./config.ts";

const execFileAsync = promisify(execFile);
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "wam-helper.mjs");

/** Token acquisition modes. `interactive_only` always shows the WAM account picker. */
export type WamMode = "silent" | "interactive" | "interactive_only";

export interface WamToken {
	accessToken: string;
	/** Unix seconds. */
	expiresAt: number;
	account: string;
}

/** Run the broker helper and return its parsed JSON line. */
async function runHelper(
	args: readonly string[],
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	if (process.platform !== "win32") throw new Error("Microsoft Entra sign-in requires Windows (WAM broker).");

	let stdout: string;
	let stderr: string;
	try {
		({ stdout, stderr } = await execFileAsync(process.execPath, [HELPER, ...args], {
			windowsHide: true,
			timeout: timeoutMs,
			signal,
			env: {
				...process.env,
				LOKI_CLIENT_ID: CLIENT_ID,
				LOKI_RESOURCE: LOKI_RESOURCE,
				LOKI_AUTHORITY: AUTHORITY,
			},
		}));
	} catch (error) {
		// Non-zero exit still carries the helper's JSON error line on stdout.
		const out = (error as { stdout?: string }).stdout;
		if (!out?.trim()) throw error;
		stdout = out;
		stderr = (error as { stderr?: string }).stderr ?? "";
	}

	const lastLine = stdout.trim().split(/\r?\n/).pop()?.trim();
	if (!lastLine) throw new Error(`Empty output from the WAM helper. stderr: ${stderr}`);
	return JSON.parse(lastLine) as Record<string, unknown>;
}

/**
 * Process-lifetime token cache. Pi refreshes OAuth credentials through
 * `refresh()` shortly before expiry; this only avoids spawning the helper for
 * calls that happen while a valid token is already in hand.
 */
let cachedToken: WamToken | null = null;
const REFRESH_SKEW_MS = 5 * 60 * 1000;

export async function acquireWamToken(mode: WamMode, loginHint?: string, signal?: AbortSignal): Promise<WamToken> {
	if (
		mode === "silent" &&
		cachedToken &&
		Date.now() + REFRESH_SKEW_MS < cachedToken.expiresAt * 1000 &&
		(!loginHint || cachedToken.account.toLowerCase() === loginHint.toLowerCase())
	) {
		return cachedToken;
	}

	const parsed = await runHelper([mode, loginHint || ""], mode === "silent" ? 25_000 : 120_000, signal);
	const accessToken = parsed.access_token;
	const expiresAt = parsed.exp;
	if (typeof parsed.error === "string" || typeof accessToken !== "string" || typeof expiresAt !== "number") {
		throw new Error(typeof parsed.error === "string" ? parsed.error : "Invalid response from the WAM helper");
	}

	cachedToken = {
		accessToken,
		expiresAt,
		account: typeof parsed.account === "string" ? parsed.account : loginHint || "m365-user",
	};
	return cachedToken;
}

/** Usernames of accounts known to the WAM broker. Returns `[]` on any failure. */
export async function listCachedAccounts(signal?: AbortSignal): Promise<string[]> {
	try {
		const parsed = await runHelper(["accounts", ""], 15_000, signal);
		return Array.isArray(parsed.accounts) ? (parsed.accounts as string[]) : [];
	} catch {
		return [];
	}
}

/** Current Windows user's UPN, or `LOKI_LOGIN_HINT` when set. */
export async function detectWindowsUpn(signal?: AbortSignal): Promise<string | undefined> {
	if (process.env.LOKI_LOGIN_HINT) return process.env.LOKI_LOGIN_HINT.trim();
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
