/**
 * Microsoft Entra sign-in for `/login`, backed by Windows WAM SSO.
 *
 * Only an `oauth` method is declared on the provider, so `/login` lists exactly
 * one entry ("Microsoft Entra" under "Sign in with an account") and selecting it
 * starts this flow directly, without an extra "choose authentication method" step.
 *
 * The stored credential holds a short-lived access token. There is no OAuth
 * refresh token: `refresh()` re-runs silent WAM SSO, which reads the MSAL cache
 * owned by the OS. `refresh` therefore carries the account hint instead.
 */

import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { LOKI_HEADERS } from "./config.ts";
import { acquireWamToken, detectWindowsUpn, listCachedAccounts, type WamMode, type WamToken } from "./wam.ts";

const REFRESH_SKEW_MS = 5 * 60 * 1000;
const ACCOUNT_HINT_PREFIX = "wam:";

function toCredential(token: WamToken): OAuthCredential {
	return {
		type: "oauth",
		access: token.accessToken,
		// No OAuth refresh token exists; carry the account hint for silent re-acquisition.
		refresh: `${ACCOUNT_HINT_PREFIX}${token.account}`,
		expires: token.expiresAt * 1000 - REFRESH_SKEW_MS,
		account: token.account,
	};
}

function accountHintOf(credential: OAuthCredential): string | undefined {
	if (typeof credential.account === "string" && credential.account) return credential.account;
	if (credential.refresh.startsWith(ACCOUNT_HINT_PREFIX)) return credential.refresh.slice(ACCOUNT_HINT_PREFIX.length);
	return undefined;
}

async function login(interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	interaction.signal.throwIfAborted();

	const cachedAccounts = await listCachedAccounts(interaction.signal);
	const detectedUpn = await detectWindowsUpn(interaction.signal);
	const defaultHint = cachedAccounts[0] || detectedUpn;

	const choice = await interaction.prompt({
		type: "select",
		message: "Select Microsoft Entra (M365) sign-in method:",
		options: [
			{
				id: "sso_auto",
				label: defaultHint ? `M365 Silent SSO (${defaultHint})` : "M365 Silent SSO (current Windows account)",
				description: "Use Windows Web Account Manager (WAM) SSO without typing a password",
			},
			{
				id: "sso_custom",
				label: "Specify M365 account (UPN / email)",
				description: "Enter a specific organization email for WAM SSO",
			},
			{
				id: "sso_picker",
				label: "Windows account picker (interactive WAM)",
				description: "Open the Windows account selector to choose or add an Entra account",
			},
		],
		signal: interaction.signal,
	});
	interaction.signal.throwIfAborted();

	let loginHint = defaultHint;
	let mode: WamMode = "interactive";

	if (choice === "sso_custom") {
		const entered = await interaction.prompt({
			type: "text",
			message: "Enter your M365 / Entra email (UPN):",
			placeholder: defaultHint || "alias@microsoft.com",
			signal: interaction.signal,
		});
		interaction.signal.throwIfAborted();
		loginHint = entered.trim() || defaultHint;
	} else if (choice === "sso_picker") {
		mode = "interactive_only";
		loginHint = undefined;
	}

	interaction.notify({
		type: "progress",
		message: `Acquiring Entra token via Windows WAM${loginHint ? ` (${loginHint})` : ""}...`,
	});

	const token = await acquireWamToken(mode, loginHint, interaction.signal);
	interaction.notify({ type: "progress", message: `Authenticated as ${token.account}.` });
	return toCredential(token);
}

async function refresh(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	return toCredential(await acquireWamToken("silent", accountHintOf(credential), signal));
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
