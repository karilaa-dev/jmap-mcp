# JMAP Mail for ChatGPT

Connect ChatGPT or another MCP client to your JMAP email accounts. Search across inboxes, read threads, and reply from the address that received a message. JMAP Mail uses Streamable HTTP and OAuth with PKCE. The server and tests run on Bun 1.4.5 and have been tested with Stalwart 1.3.0.

**Each deployment has one owner.** Sign in to the account dashboard with your primary login on the first configured provider. You can then link other accounts through separate OAuth sign-ins. JMAP Mail uses the primary JMAP Mail account for each login. Shared mailboxes available through the same JMAP session are not linked automatically.

## Set up JMAP Mail with Stalwart

The examples use `https://mail.example.com` for Stalwart and `https://mcp.example.com` for JMAP Mail. Replace both with your own URLs. Use HTTPS for public access. Forward all requests for the MCP domain to container port `3100`, including `/.well-known/` and `/oauth/callback`.

### 1. Register an OAuth client in Stalwart

In **Management → Directory → OAuth Clients**, create a public OAuth client without a client secret. JMAP Mail uses PKCE with S256. You can leave **First party** disabled and use a regular account without administrator privileges.

| Stalwart field | Value                                    |
| -------------- | ---------------------------------------- |
| Client ID      | `jmap-mcp`                               |
| Description    | `JMAP Mail`                              |
| Redirect URI   | `https://mcp.example.com/oauth/callback` |
| Scopes         | `mail`                                   |
| Grant types    | Authorization Code, Refresh Token        |

You can also register the client with the [Stalwart CLI](https://stalw.art/docs/auth/oauth/client-registration/) if you have it configured.

```sh
stalwart-cli create OAuthClient \
  --field clientId=jmap-mcp \
  --field description='JMAP Mail' \
  --field 'redirectUris={"https://mcp.example.com/oauth/callback":true}' \
  --field 'scopes={"mail":true}'
```

Check that `https://mail.example.com/.well-known/oauth-authorization-server` lists the correct public `issuer` and OAuth endpoints. If Stalwart runs behind a reverse proxy, use `STALWART_PUBLIC_URL` to set its public URL. During sign-in, JMAP Mail requests the [Stalwart mail scope](https://stalw.art/docs/auth/oauth/scopes/) and offline access using `urn:ietf:params:oauth:scope:mail offline_access`.

### 2. Configure the container

Build the image from the included [Dockerfile](Dockerfile) and set the environment variables shown in [.env.example](.env.example). Generate the encryption key once with `openssl rand -hex 32`. Keep a copy of the key separate from the database.

| Variable             | Value                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `PUBLIC_URL`         | Public MCP origin, such as `https://mcp.example.com`, without the `/mcp` path                    |
| `JMAP_ORIGIN`        | Mail server origin, such as `https://mail.example.com`, without the `/jmap` path                 |
| `OWNER_USERNAME`     | Exact `username` from the owner's JMAP session, usually a full login such as `alice@example.com` |
| `ENCRYPTION_KEY`     | Persistent AES-256-GCM key encoded as 64 hexadecimal characters                                  |
| `JMAP_CLIENT_ID`     | Defaults to `jmap-mcp`                                                                           |
| `JMAP_CLIENT_SECRET` | Required only if you registered a confidential OAuth client with the mail provider               |

On Docker hosts such as Dokploy, run **one replica** on **port 3100** with a **persistent volume mounted at `/data`**. The image includes a health check at `GET /healthz`. Use a named volume to keep data across deployments. If you mount a host directory, grant write access to the container's `bun` user (UID 1000).

To run Docker manually from the repository, create `.env` with `bun run setup` or copy `.env.example`. Fill in your settings, then run the following commands.

```sh
docker build -t jmap-mcp .
docker run -d --name jmap-mcp --restart unless-stopped \
  --env-file .env -p 127.0.0.1:3100:3100 -v jmap-mail:/data jmap-mcp
curl -fsS http://127.0.0.1:3100/healthz
```

Open `https://mcp.example.com/accounts` and sign in with Stalwart. The first sign-in binds the owner's JMAP account ID to this deployment. Keep the database and encryption key when upgrading. Use a separate database if you change the owner, public URL, or primary provider.

### 3. Connect ChatGPT

1. Open [ChatGPT Plugins](https://chatgpt.com/plugins) and select **+ → Add custom MCP server**. Availability depends on your workspace settings.
2. Enter **JMAP Mail** as the name and `https://mcp.example.com/mcp` as the server URL. Select **OAuth** with dynamic client registration (DCR). ChatGPT registers its own client with JMAP Mail. Enter your Stalwart credentials only on the Stalwart sign-in page.
3. Sign in as the owner and select one email account. The default permission is read-only. To both draft and send messages, enable both additional permissions. Select **Allow access**.
4. To add another profile, open the JMAP Mail settings in ChatGPT and choose **Add account**. In JMAP Mail, select **Add account**, sign in with the next login, select that account, and approve its permissions. If the account is already linked, simply select it. The dashboard session expires after one hour, after which the owner must sign in again.

Each individual connection can access only its selected account. The `get_profile` tool returns a stable profile ID and advertises `openai/profile` metadata. See OpenAI's guides to [connecting a custom MCP server](https://developers.openai.com/plugins/deploy/connect-chatgpt/) and [supporting multiple accounts](https://developers.openai.com/plugins/build/auth/#support-multiple-accounts).

### Use one profile for all accounts

Choose **All accounts** on the consent screen to search across inboxes or use a client that lacks a profile picker. **The permissions you grant apply to every account linked now or added later.**

Ask ChatGPT to “Show my email accounts.” In the widget, select **Add account**, sign in, then select **Refresh**. Searches without an account ID will include all linked accounts. If your MCP client does not support widgets, manage accounts at `/accounts`.

## Example prompts

- “List my email accounts and the addresses I can send from.”
- “Find unread emails from the past week across all accounts. Group them by account.”
- “Show me the thread and draft a reply from the address that received the message. Save it as a draft.”
- “Show me the sender, recipients, and draft text before sending.”

## MCP tools

| Tool                           | What it does                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_profile`, `list_accounts` | Show the connection profile, available accounts, permissions, and current sender identities.                                                      |
| `list_mailboxes`               | List folders, their roles, and message counts.                                                                                                    |
| `search_emails`                | Search by text, subject, date, folder, sender, recipient, attachment presence, or read status. Results are paginated separately for each account. |
| `read_email`, `get_thread`     | Read a message, find matching reply addresses, or review a thread without marking messages as read.                                               |
| `get_attachment`               | Retrieve an attachment up to 512 KiB using `emailId` and `blobId`.                                                                                |
| `update_email`                 | Mark a message as read or unread, add or remove a star, or move it to a single folder.                                                            |
| `create_draft`                 | Create a plain-text draft or a threaded reply with `In-Reply-To` and `References` headers.                                                        |
| `send_draft`                   | Check the sender, subject, and all recipients against the saved draft before submitting it for delivery.                                          |

### Sender aliases

JMAP Mail calls `Identity/get` when listing accounts and before creating or sending a draft. It can use the sender addresses [published by your mail server](https://stalw.art/docs/email/jmap/mail/). Catch-all addresses, forwarding addresses, and arbitrary plus addresses may be absent.

Recipient searches use message headers. For replies, `matchingIdentities` lists sender identities matching the original To, Cc, and any visible Bcc addresses. If several addresses match, specify which one to use.

## Permissions and data

- `mail.read` allows reading messages and attachments. `mail.write` allows creating drafts, changing flags, and moving messages. `mail.send` allows sending saved drafts. To let the agent draft replies for your review, leave sending disabled.
- JMAP Mail flags sending as an external action and instructs the agent to ask for confirmation. The dashboard does not prompt separately for each message. If the result is unclear, check your Sent folder before taking further action. JMAP Mail blocks repeat attempts for the same draft for up to seven days.
- OAuth codes are single-use. The server rotates MCP refresh tokens on use. Your password stays with your mail provider. JMAP Mail encrypts account details, profiles, client registrations, and grants in SQLite. It sends query results to the selected MCP client and does not cache message bodies.
- At `/accounts`, you can disconnect an account or revoke all MCP permissions. Disconnecting an account deletes its locally stored tokens. To revoke access at the provider as well, remove the authorization in the provider's connected app settings. Signing out of the dashboard ends only the browser session.
- Restrict access to proxy logs. Keep OAuth callback parameters, Authorization headers, and request bodies out of the logs. For backups, take a consistent SQLite snapshot including the write-ahead log (WAL), or stop the service before copying the volume.

## Other JMAP providers and MCP clients

Your provider must support JMAP Mail and the OAuth authorization code flow with PKCE. Sender aliases and sending require JMAP Submission. If the provider issues no refresh token, sign in again when access expires. For a single provider, you can override `JMAP_NAME` and `JMAP_SCOPE`.

To use multiple providers, set `PROVIDERS_FILE` to the path of a private JSON file inside the container. This file replaces the `JMAP_*` settings. The first entry defines the owner's provider. In this example, the second provider uses a separate OAuth domain.

```json
[
  {
    "id": "mail",
    "name": "Stalwart",
    "origin": "https://mail.example.com",
    "clientId": "jmap-mcp"
  },
  {
    "id": "work",
    "name": "Work",
    "origin": "https://mail.example.org",
    "clientId": "registered-work-client",
    "scope": "mail offline_access",
    "issuer": "https://login.example.org",
    "allowedOrigins": ["https://login.example.org"]
  }
]
```

By default, JMAP Mail uses `/.well-known/jmap` and OAuth discovery. You can specify `sessionUrl`, supply both `authorizationEndpoint` and `tokenEndpoint`, or set `clientSecret` and `authMethod` (`client_secret_post` or `client_secret_basic`). Include only trusted origins that may receive tokens in `allowedOrigins`. Never paste secrets into chat.

For other MCP clients that support OAuth DCR, set `MCP_REDIRECT_URIS` to a comma-separated list of exact callback URLs. Use HTTPS or, for local development, HTTP on a loopback address. Set `resource` to the full URL ending in `/mcp`. ChatGPT callback URLs are already allowed.

## Development and testing

```sh
bun install --frozen-lockfile
bun run setup
# Fill in .env before starting the server.
bun run start
```

By default, the local server listens on `127.0.0.1:3100` and stores its database in `data/mail.sqlite`. Override these settings with `HOST`, `PORT`, and `DATABASE_PATH`.

```sh
bun run check
bun test
bun run test:stalwart
```

The Stalwart integration test requires Docker. It starts a temporary Stalwart 1.3.0 instance on a random local port, creates two accounts under `example.test`, and signs in through the OAuth login form API. The MCP client checks profile isolation, token refresh, delivery between aliases, message reading, and reply drafts. The test removes the container when it finishes. No personal credentials are required.
