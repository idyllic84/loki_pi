/**
 * Microsoft Entra authentication helper, run as a short-lived child process by `wam.ts`.
 *
 * Authentication fallback chain:
 *   1. Windows WAM Broker (when on Windows and NativeBrokerPlugin is available)
 *   2. System Browser Authorization Code + PKCE (http://localhost loopback)
 *   3. OAuth 2.0 Device Code Flow (headless / fallback)
 *
 * Interactive prompts are streamed on stderr (`__LOKI_AUTH_EVENT__<json>`), the
 * final result is printed as a single JSON line on stdout, and the helper exits
 * explicitly so the MSAL native runtime cannot keep the host event loop alive.
 *
 * argv: <mode> [loginHint]
 *   mode = silent | interactive | interactive_only | browser | device_code | accounts | logout
 * env:
 *   LOKI_CLIENT_ID, LOKI_AUTHORITY, LOKI_RESOURCE
 *   LOKI_MSAL_CACHE_PATH   (file path for persistent non-broker MSAL token cache)
 *   LOKI_PREFERRED_METHOD  (optional: "wam" | "browser" | "device_code")
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const EVENT_PREFIX = "__LOKI_AUTH_EVENT__";

function finish(payload, code = 0) {
	process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code));
}

function emitEvent(event) {
	process.stderr.write(`${EVENT_PREFIX}${JSON.stringify(event)}\n`);
}

function errorMessageOf(err) {
	return err?.errorMessage || err?.message || String(err || "Unknown authentication error");
}

function isUserCancelled(err) {
	const msg = `${err?.errorCode || ""} ${errorMessageOf(err)}`;
	return /user_cancel|cancel(l)?ed by (the )?user|operation was cancel|consent_required.*cancel/i.test(msg);
}

function isTokenProtectionError(err) {
	const msg = `${err?.errorCode || ""} ${errorMessageOf(err)}`;
	return /\b530084\b|AADSTS530084|token protection/i.test(msg);
}

function createFileCachePlugin(cachePath) {
	if (!cachePath) return undefined;
	return {
		beforeCacheAccess: async (cacheContext) => {
			if (!existsSync(cachePath)) return;
			try {
				cacheContext.tokenCache.deserialize(readFileSync(cachePath, "utf8"));
			} catch {
				// Ignore corrupted cache; a fresh sign-in will overwrite it.
			}
		},
		afterCacheAccess: async (cacheContext) => {
			if (!cacheContext.cacheHasChanged) return;
			const dir = dirname(cachePath);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const tmp = `${cachePath}.${process.pid}.tmp`;
			writeFileSync(tmp, cacheContext.tokenCache.serialize(), { encoding: "utf8", mode: 0o600 });
			renameSync(tmp, cachePath);
		},
	};
}

async function loadNativeBroker() {
	if (process.platform !== "win32" || process.env.LOKI_DISABLE_WAM === "1") return null;
	for (const spec of [
		"@azure/msal-node-extensions/dist/broker/NativeBrokerPlugin.mjs",
		"@azure/msal-node-extensions",
	]) {
		try {
			const mod = await import(spec);
			const Ctor = mod.NativeBrokerPlugin || mod.default?.NativeBrokerPlugin;
			if (!Ctor) continue;
			const broker = new Ctor();
			if (broker.isBrokerAvailable) return broker;
			return null;
		} catch {
			// Fall back to non-broker flows.
		}
	}
	return null;
}

function pickAccount(accounts, loginHint) {
	if (!Array.isArray(accounts) || accounts.length === 0) return undefined;
	const hint = loginHint?.toLowerCase();
	return (hint && accounts.find((a) => a.username?.toLowerCase() === hint)) || accounts[0];
}

function hasGraphicalBrowser() {
	if (process.env.LOKI_DISABLE_BROWSER === "1") return false;
	if (process.platform === "win32" || process.platform === "darwin") return true;
	return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);
}

function openSystemBrowser(url) {
	if (!hasGraphicalBrowser()) {
		throw new Error("No graphical browser environment available; falling back to device code sign-in.");
	}
	emitEvent({ type: "browser_url", url });
	let cmd;
	let args;
	if (process.platform === "win32") {
		cmd = "rundll32.exe";
		args = ["url.dll,FileProtocolHandler", url];
	} else if (process.platform === "darwin") {
		cmd = "open";
		args = [url];
	} else {
		cmd = "xdg-open";
		args = [url];
	}
	const child = spawn(cmd, args, {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	child.on("error", () => {});
	child.unref();
}

function formatSuccess(result, authMethod, loginHint) {
	return {
		access_token: result.accessToken,
		exp: result.expiresOn ? Math.floor(result.expiresOn.getTime() / 1000) : Math.floor(Date.now() / 1000) + 3600,
		account: result.account?.username || loginHint || "m365-user",
		auth_method: authMethod,
	};
}

async function tryWam(msal, broker, mode, loginHint, scopes) {
	const pca = new msal.PublicClientApplication({
		auth: { clientId: process.env.LOKI_CLIENT_ID, authority: process.env.LOKI_AUTHORITY },
		broker: { nativeBrokerPlugin: broker },
	});
	const accounts = await pca.getAllAccounts();
	const account = pickAccount(accounts, loginHint);

	let result = null;
	let silentError;
	if (mode !== "interactive_only" && account) {
		try {
			result = await pca.acquireTokenSilent({ account, scopes });
		} catch (err) {
			silentError = err;
		}
	}

	if (!result?.accessToken && (mode === "interactive" || mode === "interactive_only")) {
		result = await pca.acquireTokenInteractive({
			scopes,
			loginHint,
			account: mode === "interactive" ? account : undefined,
			prompt: mode === "interactive_only" ? "select_account" : undefined,
			openBrowser: async () => {
				throw new Error("Browser sign-in is not supported inside WAM broker mode.");
			},
		});
	}

	if (!result?.accessToken) {
		throw silentError || new Error("No Entra account available for silent WAM SSO.");
	}
	return formatSuccess(result, "wam", loginHint);
}

function createNonBrokerPca(msal, cachePath) {
	const cachePlugin = createFileCachePlugin(cachePath);
	return new msal.PublicClientApplication({
		auth: { clientId: process.env.LOKI_CLIENT_ID, authority: process.env.LOKI_AUTHORITY },
		...(cachePlugin ? { cache: { cachePlugin } } : {}),
	});
}

async function tryCachedSilent(msal, cachePath, loginHint, scopes, preferredMethod) {
	const pca = createNonBrokerPca(msal, cachePath);
	const accounts = await pca.getTokenCache().getAllAccounts();
	const account = pickAccount(accounts, loginHint);
	if (!account) throw new Error("No cached non-broker Entra account available.");
	const result = await pca.acquireTokenSilent({ account, scopes });
	if (!result?.accessToken) throw new Error("Cached silent token refresh returned no access token.");
	const method = preferredMethod === "device_code" ? "device_code" : "browser";
	return formatSuccess(result, method, loginHint);
}

async function tryBrowserPkce(msal, cachePath, loginHint, scopes, forceSelectAccount) {
	if (!hasGraphicalBrowser()) {
		throw new Error("No graphical browser available in this environment.");
	}
	const pca = createNonBrokerPca(msal, cachePath);
	const result = await pca.acquireTokenInteractive({
		scopes,
		loginHint: forceSelectAccount ? undefined : loginHint,
		prompt: forceSelectAccount || !loginHint ? "select_account" : undefined,
		openBrowser: async (url) => openSystemBrowser(url),
		successTemplate:
			"<html><body style='font-family:sans-serif;padding:24px'><h2>Signed in to Loki</h2><p>You can close this browser tab and return to Pi.</p></body></html>",
		errorTemplate:
			"<html><body style='font-family:sans-serif;padding:24px'><h2>Sign-in failed</h2><p>{{error}}: {{errorDescription}}</p></body></html>",
	});
	if (!result?.accessToken) throw new Error("Browser PKCE sign-in returned no access token.");
	return formatSuccess(result, "browser", loginHint);
}

async function tryDeviceCode(msal, cachePath, loginHint, scopes) {
	const pca = createNonBrokerPca(msal, cachePath);
	const result = await pca.acquireTokenByDeviceCode({
		scopes,
		deviceCodeCallback: (resp) => {
			emitEvent({
				type: "device_code",
				verificationUri: resp.verificationUri,
				userCode: resp.userCode,
				message: resp.message,
			});
		},
	});
	if (!result?.accessToken) throw new Error("Device code sign-in returned no access token.");
	return formatSuccess(result, "device_code", loginHint);
}

async function main() {
	const [mode, rawHint] = process.argv.slice(2);
	const loginHint = rawHint || undefined;
	const cachePath = process.env.LOKI_MSAL_CACHE_PATH || "";
	const preferredMethod = (process.env.LOKI_PREFERRED_METHOD || "").toLowerCase();

	if (mode === "logout") {
		if (cachePath && existsSync(cachePath)) {
			try {
				unlinkSync(cachePath);
			} catch {}
		}
		return finish({ ok: true });
	}

	let msal;
	try {
		msal = await import("@azure/msal-node");
	} catch (error) {
		return finish(
			{ error: `MSAL module not found. Run \`npm install\` in the extension directory. (${errorMessageOf(error)})` },
			1,
		);
	}

	const wamScopes = [`${process.env.LOKI_RESOURCE}/.default`];
	const nonBrokerScopes = [`${process.env.LOKI_RESOURCE}/.default`, "offline_access"];
	const broker = await loadNativeBroker();

	if (mode === "accounts") {
		const seen = new Set();
		const add = (list) => {
			for (const a of list || []) {
				if (a?.username) seen.add(a.username);
			}
		};
		if (broker) {
			try {
				const pca = new msal.PublicClientApplication({
					auth: { clientId: process.env.LOKI_CLIENT_ID, authority: process.env.LOKI_AUTHORITY },
					broker: { nativeBrokerPlugin: broker },
				});
				add(await pca.getAllAccounts());
			} catch {}
		}
		if (cachePath) {
			try {
				const pca = createNonBrokerPca(msal, cachePath);
				add(await pca.getTokenCache().getAllAccounts());
			} catch {}
		}
		return finish({ accounts: [...seen] });
	}

	if (mode === "silent") {
		const errors = [];
		const tryOrder =
			preferredMethod === "browser" || preferredMethod === "device_code"
				? ["cache", "wam"]
				: ["wam", "cache"];

		for (const step of tryOrder) {
			if (step === "wam") {
				if (!broker) continue;
				try {
					return finish(await tryWam(msal, broker, "silent", loginHint, wamScopes));
				} catch (err) {
					errors.push(`WAM: ${errorMessageOf(err)}`);
				}
			} else if (cachePath) {
				try {
					return finish(await tryCachedSilent(msal, cachePath, loginHint, nonBrokerScopes, preferredMethod));
				} catch (err) {
					errors.push(`Cache: ${errorMessageOf(err)}`);
				}
			}
		}
		return finish(
			{
				error:
					errors.length > 0
						? `Silent Entra sign-in failed (${errors.join("; ")}). Run /login.`
						: "No Entra account available for silent SSO; run /login.",
			},
			1,
		);
	}

	if (mode === "browser") {
		try {
			return finish(await tryBrowserPkce(msal, cachePath, loginHint, nonBrokerScopes, !loginHint));
		} catch (err) {
			return finish({ error: errorMessageOf(err) }, 1);
		}
	}

	if (mode === "device_code") {
		try {
			return finish(await tryDeviceCode(msal, cachePath, loginHint, nonBrokerScopes));
		} catch (err) {
			return finish({ error: errorMessageOf(err) }, 1);
		}
	}

	const errors = [];
	if (broker) {
		try {
			return finish(await tryWam(msal, broker, mode, loginHint, wamScopes));
		} catch (err) {
			if (isUserCancelled(err) || isTokenProtectionError(err)) {
				return finish({ error: errorMessageOf(err) }, 1);
			}
			errors.push(`WAM: ${errorMessageOf(err)}`);
			emitEvent({ type: "fallback", from: "wam", to: "browser", reason: errorMessageOf(err) });
		}
	}

	try {
		return finish(
			await tryBrowserPkce(msal, cachePath, loginHint, nonBrokerScopes, mode === "interactive_only"),
		);
	} catch (err) {
		if (isUserCancelled(err) || isTokenProtectionError(err)) {
			return finish({ error: errorMessageOf(err) }, 1);
		}
		errors.push(`Browser PKCE: ${errorMessageOf(err)}`);
		emitEvent({ type: "fallback", from: "browser", to: "device_code", reason: errorMessageOf(err) });
	}

	try {
		return finish(await tryDeviceCode(msal, cachePath, loginHint, nonBrokerScopes));
	} catch (err) {
		errors.push(`Device code: ${errorMessageOf(err)}`);
		return finish({ error: `Entra sign-in failed. ${errors.join(" | ")}` }, 1);
	}
}

main().catch((error) => finish({ error: errorMessageOf(error) }, 1));
