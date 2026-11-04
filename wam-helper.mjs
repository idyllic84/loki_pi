/**
 * WAM broker helper, run as a short-lived child process by `wam.ts`.
 *
 * The MSAL native runtime keeps the Node event loop alive after any broker
 * call, so it must not run inside pi itself (one-shot commands such as
 * `pi -p` would never exit). This script performs one operation, prints a
 * single JSON line on stdout and exits explicitly.
 *
 * argv: <mode> [loginHint]
 *   mode = silent | interactive | interactive_only | accounts
 * env:  LOKI_CLIENT_ID, LOKI_AUTHORITY, LOKI_RESOURCE
 */

function finish(payload, code = 0) {
	process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code));
}

async function main() {
	const [mode, rawHint] = process.argv.slice(2);
	const loginHint = rawHint || undefined;
	const scopes = [`${process.env.LOKI_RESOURCE}/.default`];

	let msal;
	let extensions;
	try {
		msal = await import("@azure/msal-node");
		extensions = await import("@azure/msal-node-extensions");
	} catch (error) {
		return finish(
			{
				error: `MSAL modules not found. Run \`npm install\` in the pi-loki-provider extension directory. (${error?.message ?? error})`,
			},
			1,
		);
	}

	const broker = new extensions.NativeBrokerPlugin();
	if (!broker.isBrokerAvailable) return finish({ error: "Windows WAM broker is unavailable on this machine." }, 1);

	const pca = new msal.PublicClientApplication({
		auth: { clientId: process.env.LOKI_CLIENT_ID, authority: process.env.LOKI_AUTHORITY },
		broker: { nativeBrokerPlugin: broker },
	});

	const accounts = await pca.getAllAccounts();
	if (mode === "accounts") return finish({ accounts: accounts.map((a) => a.username).filter(Boolean) });

	const hint = loginHint?.toLowerCase();
	const account = (hint && accounts.find((a) => a.username?.toLowerCase() === hint)) || accounts[0];

	let result = null;
	let silentError;
	if (mode !== "interactive_only" && account) {
		try {
			result = await pca.acquireTokenSilent({ account, scopes });
		} catch (error) {
			silentError = error;
		}
	}

	if (!result?.accessToken && (mode === "interactive" || mode === "interactive_only")) {
		result = await pca.acquireTokenInteractive({
			scopes,
			loginHint,
			account: mode === "interactive" ? account : undefined,
			prompt: mode === "interactive_only" ? "select_account" : undefined,
			// The broker shows its own window; a browser is never needed.
			openBrowser: async () => {
				throw new Error("Browser sign-in is not supported; the WAM broker handles interaction.");
			},
		});
	}

	if (!result?.accessToken) {
		const message = silentError?.errorMessage || silentError?.message || "No Entra account available for silent SSO; run /login.";
		return finish({ error: message }, 1);
	}

	return finish({
		access_token: result.accessToken,
		exp: result.expiresOn ? Math.floor(result.expiresOn.getTime() / 1000) : Math.floor(Date.now() / 1000) + 3600,
		account: result.account?.username || loginHint || "m365-user",
	});
}

main().catch((error) => finish({ error: error?.errorMessage || error?.message || String(error) }, 1));
