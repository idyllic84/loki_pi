/**
 * Microsoft Entra sign-in for `/login`, backed by Windows WAM SSO with
 * automatic fallback to Browser PKCE and OAuth 2.0 Device Code Flow.
 *
 * Only an `oauth` method is declared on the provider, so `/login` lists exactly
 * one entry ("Microsoft Entra" under "Sign in with an account") and selecting it
 * starts this flow directly, without an extra "choose authentication method" step.
 *
 * The stored credential holds a short-lived access token and carries the
 * authentication method + account hint in `refresh` (`<method>:<account>`),
 * so `refresh()` re-acquires silently from WAM or the persistent MSAL cache.
 */

import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { LOKI_HEADERS } from "./config.ts";
import {
	acquireWamToken,
	detectWindowsUpn,
	listCachedAccounts,
	type AuthMethod,
	type AuthPromptEvent,
	type WamMode,
	type WamToken,
} from "./wam.ts";

const REFRESH_SKEW_MS = 5 * 60 * 1000;
const METHOD_PREFIXES: readonly AuthMethod[] = ["wam", "browser", "device_code"];

function toCredential(token: WamToken): OAuthCredential {
	const method: AuthMethod = token.authMethod || "wam";
	return {
		type: "oauth",
		access: token.accessToken,
		refresh: `${method}:${token.account}`,
		expires: token.expiresAt * 1000 - REFRESH_SKEW_MS,
		account: token.account,
	};
}

function parseRefreshDescriptor(credential: OAuthCredential): {
	account?: string;
	preferredMethod?: AuthMethod;
} {
	let preferredMethod: AuthMethod | undefined;
	let parsedAccount: string | undefined;
	for (const method of METHOD_PREFIXES) {
		const prefix = `${method}:`;
		if (credential.refresh.startsWith(prefix)) {
			preferredMethod = method;
			parsedAccount = credential.refresh.slice(prefix.length) || undefined;
			break;
		}
	}
	const account = typeof credential.account === "string" && credential.account ? credential.account : parsedAccount;
	return { account, preferredMethod };
}

function notifyAuthPrompt(interaction: ProviderAuthInteraction, event: AuthPromptEvent): void {
	if (event.type === "fallback") {
		interaction.notify({
			type: "progress",
			message: `${event.from} sign-in unavailable; falling back to ${event.to}...`,
		});
	} else if (event.type === "browser_url") {
		interaction.notify({
			type: "progress",
			message: `Opened browser for Microsoft Entra sign-in. URL: ${event.url}`,
		});
	} else if (event.type === "device_code") {
		interaction.notify({
			type: "progress",
			message: event.message || `Open ${event.verificationUri} and enter code ${event.userCode}`,
		});
	}
}

async function login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	interaction.signal.throwIfAborted();

	const cachedAccounts = await listCachedAccounts(interaction.signal);
	const detectedUpn = await detectWindowsUpn(interaction.signal);
	const defaultHint = cachedAccounts[0] || detectedUpn;
	const isWindows = process.platform === "win32";

	const options = isWindows
		? [
				{
					id: "sso_auto",
					label: defaultHint ? `M365 Silent SSO (${defaultHint})` : "M365 Silent SSO (WAM with auto-fallback)",
					description: "Use Windows WAM SSO; falls back to browser PKCE or device code if WAM is unavailable",
				},
				{
					id: "sso_custom",
					label: "Specify M365 account (UPN / email)",
					description: "Enter a specific organization email to sign in with",
				},
				{
					id: "sso_picker",
					label: "Windows account picker (interactive WAM)",
					description: "Open the Windows account selector to choose or add an Entra account",
				},
				{
					id: "browser_pkce",
					label: "Browser sign-in (PKCE, without WAM)",
					description: "Sign in using your system browser with local callback (for tenants without WAM)",
				},
				{
					id: "device_code",
					label: "Device code sign-in",
					description: "Sign in via verification code on any browser (for headless or remote sessions)",
				},
			]
		: [
				{
					id: "browser_pkce",
					label: defaultHint ? `Browser sign-in (${defaultHint})` : "Browser sign-in (PKCE)",
					description: "Sign in using your system browser with local callback",
				},
				{
					id: "sso_custom",
					label: "Specify M365 account (UPN / email)",
					description: "Enter a specific organization email for browser sign-in",
				},
				{
					id: "device_code",
					label: "Device code sign-in",
					description: "Sign in via verification code on any browser (for headless or remote sessions)",
				},
			];

	const choice = await interaction.prompt({
		type: "select",
		message: "Select Microsoft Entra (M365) sign-in method:",
		options,
		signal: interaction.signal,
	});
	interaction.signal.throwIfAborted();

	let loginHint = defaultHint;
	let mode: WamMode = isWindows ? "interactive" : "browser";

	if (choice === "sso_custom") {
		const entered = await interaction.prompt({
			type: "text",
			message: "Enter your M365 / Entra email (UPN):",
			placeholder: defaultHint || "user@example.com",
			signal: interaction.signal,
		});
		interaction.signal.throwIfAborted();
		loginHint = entered.trim() || defaultHint;
	} else if (choice === "sso_picker") {
		mode = "interactive_only";
		loginHint = undefined;
	} else if (choice === "browser_pkce") {
		mode = "browser";
		loginHint = isWindows ? undefined : defaultHint;
	} else if (choice === "device_code") {
		mode = "device_code";
		loginHint = undefined;
	}

	const label =
		mode === "browser"
			? "system browser (PKCE)"
			: mode === "device_code"
				? "device code flow"
				: "Microsoft Entra";
	interaction.notify({
		type: "progress",
		message: `Acquiring Entra token via ${label}${loginHint ? ` (${loginHint})` : ""}...`,
	});

	const token = await acquireWamToken(mode, loginHint, {
		signal: interaction.signal,
		onPrompt: (ev) => notifyAuthPrompt(interaction, ev),
	});
	interaction.notify({ type: "progress", message: `Authenticated as ${token.account}.` });
	return toCredential(token);
}

async function refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const { account, preferredMethod } = parseRefreshDescriptor(credential);
	return toCredential(await acquireWamToken("silent", account, { signal, preferredMethod }));
}

export const lokiEntraOAuth: OAuthAuth = {
	name: "Microsoft Entra",
	loginLabel: "Sign in with Microsoft Entra",
	// Access is tied to a corporate identity, not a consumer subscription.
	isSubscription: false,
	login,
	refresh,
	toAuth: async (credential) => ({
		apiKey: credential.access,
		headers: { ...LOKI_HEADERS, Authorization: `Bearer ${credential.access}` },
	}),
};
