# loki_pi

Connect [Pi Coding Agent](https://pi.dev) to Loki using your corporate Microsoft 365 account. Use Claude, GPT, and other Loki models natively in Pi along with built-in web search and webpage reading via MCP.

## Prerequisites

- A corporate Microsoft 365 account with access to the Loki service.
- A working `pi` installation (with built-in MCP support recommended).
- On Windows, sign-in uses Windows WAM SSO by default (required for tenants with Entra Token Protection). On macOS, Linux, or Windows environments where WAM is unavailable, sign-in automatically falls back to **Browser PKCE** or **Device Code Flow**.

> This extension is not an official Microsoft or Pi product. Installing it does not grant access to Loki; all requests are sent using your corporate identity and are subject to upstream service and organizational policies.

## Step 1: Install the Extension

Install directly from Git (recommended):

```powershell
pi install git:github.com/idyllic84/loki_pi
```

Or clone locally and install:

```powershell
git clone https://github.com/idyllic84/loki_pi.git
cd loki_pi
npm install
pi install .
```

Verify installed extensions:

```powershell
pi list
```

## Step 2: Launch Pi and Sign In

Start Pi:

```powershell
pi
```

**Inside the Pi session, run:**

```text
/login
```

Choose **Microsoft Entra**, then pick your sign-in method:

- **M365 Silent SSO** *(Windows)*: Silently authenticates using Windows WAM SSO, with automatic fallback to Browser PKCE or Device Code if WAM is unavailable.
- **Specify M365 account (UPN / email)**: Manually enter the corporate email address to use.
- **Windows account picker** *(Windows)*: Open the Windows system account picker to switch or add an account.
- **Browser sign-in (PKCE)**: Sign in via your system browser with a local callback (for macOS, Linux, or tenants without WAM).
- **Device code sign-in**: Sign in using a verification code on any browser (for headless or remote sessions).

Once signed in, Pi fetches the live model catalog from the active endpoint and silently refreshes tokens before expiry. To sign out, run `/logout` and choose **Microsoft Entra**.

## Step 3: Pick a Model and Reasoning Level with `/model`

Inside the Pi session, run:

```text
/model
```

Search for `loki` and select a model such as `loki/claude-opus-5.5`, `loki/claude-opus-5`, or `loki/gpt-61-sol`. Press `Ctrl+S` to save it as your default model.

Adjust reasoning effort:

- Run `/thinking` to pick a supported level for the active model; or
- Press `Shift+Tab` to cycle reasoning levels.

You can also specify the model and reasoning level directly from the command line:

```powershell
pi --model loki/claude-opus-5.5:high
```

Models are always discovered live from the server with no static model list; available models and thinking levels match what `/model` and `/thinking` show.

## Other Common Features

### Check Cloud Usage

```text
/loki-usage
```

Shows `ai_credits` consumed in the current billing period, estimated USD value, quota limit, and reset time.

### Switch Endpoints

The default endpoint is **prod** (production) and typically does not need to be changed.

```text
/loki-endpoint
/loki-endpoint prod
/loki-endpoint msit
/loki-endpoint df
```

Running `/loki-endpoint` without arguments opens an interactive selector. Switching endpoints refreshes the model catalog and MCP connection, and saves custom endpoints to `~/.pi/agent/loki.json`.

### Web Search and Webpage Reading (MCP)

The extension automatically registers a **`loki-web`** MCP server exposing two independent tools:

- `mcp__loki_web__web`: Search for webpage titles, URLs, and dates.
- `mcp__loki_web__browse`: Fetch readable text from a single URL (up to 20,000 characters).

Both tools reuse your Loki sign-in with no separate API key required. Run `/mcp` in a Pi session to check connection status; if you just signed in and the server is not connected yet, reconnect it in `/mcp` or run `/reload`.

## Updating

If installed from Git:

```powershell
pi update git:github.com/idyllic84/loki_pi
```

If installed from a local directory:

```powershell
git pull --ff-only
npm install
```

Then run `/reload` inside Pi or restart Pi.

## Troubleshooting

### Loki models do not appear in `/model`

Confirm you have completed `/login` → **Microsoft Entra**, then run `/reload` or reopen `/model`. Also ensure Pi was not started with `--offline` or `PI_OFFLINE`, as offline mode skips live Loki catalog discovery.

### Sign-in fails or requests return errors

Run `/login` again, choose **Windows account picker** to verify the corporate account, and confirm that the account has access to the selected Loki endpoint.

### `loki-web` is not connected in `/mcp`

Sign in with `/login` first, then reconnect in `/mcp` or run `/reload`. Note that running `pi mcp list` outside a session does not load session extensions—check status with `/mcp` inside an active Pi session.

## Privacy & Uninstall

- Credentials are stored by Pi in `~/.pi/agent/auth.json`, non-WAM MSAL refresh tokens in `~/.pi/agent/loki-msal-cache.json`, and custom endpoint settings in `~/.pi/agent/loki.json`. Do not share or commit these files.
- Failed requests append non-sensitive trace metadata (`request-id`, `x-correlationid`, `ms-cv`, `conversation-id`) to the error message and `~/.pi/agent/loki-errors.log`.
- Do not include unauthorized data in prompts, search queries, or URLs; treat fetched webpage content as untrusted external data.
- Never point `/loki-endpoint` to an untrusted custom URL, as it would receive your bearer token and request payload.

To uninstall:

```powershell
pi remove git:github.com/idyllic84/loki_pi
```

If you installed from a local directory, pass that path instead. To remove stored credentials before uninstalling, run `/logout` inside Pi first.
