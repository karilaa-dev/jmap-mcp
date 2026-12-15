# JMAP Mail for ChatGPT

Connect ChatGPT or another MCP client to your JMAP email accounts. Search across inboxes, review conversations, edit drafts, and reply with attachments from the address that received a message. Get new inbox alerts over JMAP EventSource in supported ChatGPT conversations. JMAP Mail uses Streamable HTTP and OAuth with PKCE. The server and tests run on Bun 1.4.5 and have been tested with Stalwart 1.3.0.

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
2. Enter **JMAP Mail** as the name and `https://mcp.example.com/mcp` as the server URL. Select **OAuth** and choose **Client ID Metadata Document (CIMD)** if prompted. Leave the client ID and secret fields empty. Review the permissions and select **Create as a plugin**.
3. Sign in as the owner and select one email account. The default permission is read-only. To both draft and send messages, enable both additional permissions. Select **Allow access**.
4. To add another profile, open the JMAP Mail settings in ChatGPT and choose **Add account**. In JMAP Mail, select **Add account**, sign in with the next login, select that account, and approve its permissions. If the account is already linked, simply select it. The dashboard session expires after one hour, after which the owner must sign in again.

Each individual connection can access only its selected account. The `get_profile` tool returns a stable profile ID and advertises `openai/profile` metadata. See OpenAI's guides to [connecting a custom MCP server](https://developers.openai.com/plugins/deploy/connect-chatgpt/) and [supporting multiple accounts](https://developers.openai.com/plugins/build/auth/#support-multiple-accounts).

### Upgrading to 0.4.0

Keep the database, encryption key, Stalwart OAuth client, permissions, and deployment settings. Check that `GET /healthz` reports version `0.4.0`. Active subscriptions from 0.3.0 resume automatically with the same deadlines, checkpoints, and queued deliveries. No new environment variables, OAuth scopes, or incoming webhook routes are required. Open **Inbox alerts** on the signed-in `/accounts` page to check each connection.

If upgrading from 0.2.x or earlier, refresh the tools before sending mail. In [ChatGPT Plugins](https://chatgpt.com/plugins), open **JMAP Mail → Refresh**, review the updated tools, and start a new conversation. See [OpenAI's refresh instructions](https://developers.openai.com/plugins/deploy/connect-chatgpt/#refresh-metadata).

The server advertises 17 tools and the `email.received` event. The `send_draft` tool requires the exact `draftVersion` from the saved draft. Existing drafts can be reviewed with `read_email` to get this value. An existing read-only connection remains read-only.

### Upgrading from 0.1.x

Keep your existing database, encryption key, public URL, and Stalwart client. The two OAuth connections serve different purposes.

- **ChatGPT → JMAP Mail.** Version 0.2.0 supports [ChatGPT's preferred CIMD flow](https://developers.openai.com/plugins/build/auth/#client-registration). The server fetches [ChatGPT's public client document](https://chatgpt.com/oauth/client.json) over HTTPS and checks the exact client ID and callback. ChatGPT uses PKCE with S256 and the public client method `none`. This flow has no `POST /register` step. Existing dynamic client registrations (DCR) continue to work.
- **JMAP Mail → Stalwart.** Keep the Stalwart callback at `https://mcp.example.com/oauth/callback`. Enter mail credentials only on the Stalwart sign-in page. The ChatGPT redirect URL belongs to the first connection.

If a previous creation attempt failed, start a fresh **Add custom MCP server** flow so ChatGPT reads the new metadata. For an existing plugin, use **Refresh** to update discovery.

### Troubleshooting “Some app settings were rejected”

Check the server's public HTTPS responses and compare the time of the failed attempt with proxy events and application logs. A successful dashboard login tests the Stalwart connection only. A request from your computer can succeed while ChatGPT's requests receive an interactive challenge.

| Request                                               | Expected result                                                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /.well-known/oauth-protected-resource/mcp`       | HTTP 200 JSON with the full MCP resource URL, issuer, and mail scopes                                                                           |
| `GET /.well-known/oauth-authorization-server`         | HTTP 200 JSON with `client_id_metadata_document_supported` and `authorization_response_iss_parameter_supported` both set to `true`, plus `S256` |
| `POST /mcp` without credentials                       | HTTP 401 with a `WWW-Authenticate` header pointing to the protected resource metadata                                                           |
| `POST /register` with valid client metadata, DCR only | HTTP 201 JSON with a client ID                                                                                                                  |
| `POST /token` with an approved code and verifier      | HTTP 200 JSON with tokens                                                                                                                       |

A [Cloudflare challenge](https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/) returns HTML with `cf-mitigated: challenge`. An automated OAuth client cannot complete it. For requests that reach the app with a Cloudflare Ray ID, the server logs the ID, method, route, and status on `/register`, `/authorize`, `/token`, and `/mcp`. It omits query parameters, bodies, and credentials. A challenge issued at the edge can leave no matching entry at the origin.

If the challenge affects only `/register`, use CIMD. Both flows still require discovery, `/token`, and `/mcp` to work without interactive challenges. [Bot Fight Mode](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/#rules) applies across the zone and ignores WAF Skip rules. If other requests are challenged, review the zone policy with the operator. [Super Bot Fight Mode](https://developers.cloudflare.com/bots/get-started/super-bot-fight-mode/) supports exceptions scoped to the MCP host and affected routes. Keep rate limits, OAuth, and other WAF checks enabled. A user agent or cloud provider alone cannot establish client identity.

### Use one profile for all accounts

Choose **All accounts** on the consent screen to search across inboxes or use a client that lacks a profile picker. **The permissions you grant apply to every account linked now or added later.**

Ask ChatGPT to “Show my email accounts.” In the widget, select **Add account**, sign in, then select **Refresh**. Searches without an account ID will include all linked accounts. If your MCP client does not support widgets, manage accounts at `/accounts`.

## Example prompts

- “List my email accounts and the addresses I can send from.”
- “Find unread emails from the past week across all accounts. Group them by account.”
- “Show me the thread and draft a reply from the address that received the message. Save it as a draft.”
- “Attach the PDF I just uploaded to my latest draft. Keep its existing attachments and show me the result before sending.”
- “Forward this thread’s last message with its attachments to Alex. Save it as a draft.”
- “Summarize the five most recent conversations and give me a private link to each message.”
- “When new mail from billing@example.com arrives in my work inbox, notify me with a link. Do not reply.”

## MCP tools

| Tool                                           | What it does                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_profile`, `list_accounts`                 | Show the authenticated profile, linked accounts, permissions, sender identities, and inbox alert status.                                        |
| `list_mailboxes`                               | List folders, their roles, and message counts.                                                                                                  |
| `search_emails`                                | Search by text, body, subject, date, folder, sender, To, Cc, Bcc, attachment presence, star, or read status. Results are paginated per account. |
| `read_email`, `get_thread`                     | Read a message with attachment details or get a page of thread summaries. Reading leaves the read flag unchanged.                               |
| `batch_read_email`, `batch_read_email_threads` | Read up to ten messages or five threads with text per call. Thread pages include up to six messages per conversation.                           |
| `get_attachment`                               | Get original file bytes, a supported image, short text, or a private download link.                                                             |
| `changes_since`                                | Get a per-account checkpoint and retrieve subsequent creates, updates, and deletions.                                                           |
| `update_email`, `batch_update_emails`          | Mark messages read or unread, toggle stars, or move to one folder. Batch changes require up to 40 explicit IDs and report individual failures.  |
| `list_drafts`                                  | Find saved drafts in the Drafts folder.                                                                                                         |
| `create_draft`, `update_draft`                 | Save or edit a plain-text draft with optional files. Replies preserve threading headers.                                                        |
| `forward_email`                                | Prepare a forward with the original text and files or attach the complete original message as an `.eml` file.                                   |
| `send_draft`                                   | Verify the exact reviewed message version, sender, subject, and all recipients before submission.                                               |

### Attachments and private links

Upload a file in the conversation, then ask ChatGPT to attach it. Draft tools accept [ChatGPT file inputs](https://developers.openai.com/plugins/reference/#define-file-inputs) in `files`. The server fetches the temporary direct HTTPS file and uploads its bytes to the selected JMAP account. To reuse an existing attachment within that account, pass `attachments` with pairs of `emailId` and `blobId` from `read_email`. The server verifies each attachment belongs to the specified message.

- Each draft can include up to ten files totaling 25 MiB before MIME encoding. A provider may enforce smaller file or message limits. File downloads are limited to 25 MiB each.
- `get_attachment` defaults to `auto`. It returns short text inline, common images as MCP images, and other files as embedded MCP resources. Use `format: "file"` for original bytes or `format: "link"` to avoid a large tool result. File rendering and tool response limits depend on the client.
- Message and file links open on the JMAP Mail host. They require the owner's browser session and return to the requested item after sign-in. Links contain no credentials. The reader displays escaped text and loads no remote email content.
- `forward_email` defaults to quoting the original text and copying attachments. With `asAttachment: true`, the entire original message is attached, including its raw headers. Check the headers for private information before sharing.

### Reviewing and editing drafts

1. Find a draft with `list_drafts`. Pass its ID to `read_email` to inspect the sender, To, Cc, Bcc, subject, body, files, and `draftVersion`.
2. Pass the ID and version to `update_draft` with just the desired changes. Omitted fields stay in place. New files are appended. Use `keepAttachmentIds` to select existing blob IDs to keep, or an empty array to remove all existing attachments. Edit rich-text drafts in your mail client to preserve their formatting.
3. Review the **new email ID and version** after every edit. [JMAP message content is immutable](https://www.rfc-editor.org/rfc/rfc8621.html#section-4.6). JMAP Mail creates and checks the replacement before removing the previous draft with a state precondition. If another change prevents cleanup, both drafts may remain. Check the returned warning and Drafts folder.
4. Confirm the exact sender, recipients, text and files before calling `send_draft`. Its version binds the account, email ID and complete message blob, including attachments. Forwarding and editing never submit mail.

### New mail and scheduled checks

In an eligible cloud conversation, ask ChatGPT to monitor one linked inbox. [MCP Events](https://developers.openai.com/plugins/build/mcp-events/) availability depends on the client and workspace. Each `email.received` subscription requires an `accountId` and can filter by an exact `from` address. The sender filter matches the From header, which does not prove the sender's identity. Ask ChatGPT to stop monitoring to unsubscribe.

JMAP Mail opens one persistent [JMAP EventSource](https://www.rfc-editor.org/rfc/rfc8620.html#section-7.3) stream for each account with an active subscription. All aliases delivering to the same Inbox are covered. No monitoring begins on installation. The connector never polls idle mailboxes. [Stalwart](https://stalw.art/docs/http/jmap/push/) sends a keep-alive after 30 idle seconds. The keep-alive causes no mail requests. Your mail server's reverse proxy must allow the authenticated `text/event-stream` response to pass through without buffering. A provider must advertise an `eventSourceUrl` on an allowed origin to accept new subscriptions.

An Email state change triggers `Email/changes` from the saved checkpoint. JMAP Mail also catches up after opening or reopening a stream, including after a restart or token refresh. It processes all pages and saves each checkpoint together with pending deliveries. Only newly created messages still in the Inbox qualify. Moving existing mail, marking it read, and saving drafts do not trigger new-mail alerts.

The server verifies the public HTTPS callback and signs deliveries. Events contain opaque account, email and thread IDs, a private message link, and event metadata. The client can request content separately. The encrypted database stores up to 20 subscriptions, signing secrets, checkpoints, pending events and delivery timestamps. Transient delivery failures receive up to five attempts with the same event ID, even without another incoming message.

#### Checking delivery and renewal

- Expand **Inbox alerts** on the owner dashboard to see all active subscriptions. Ask ChatGPT to check `list_accounts` for the current connection's `notifications`. A connected stream confirms the upstream connection. **Last webhook accepted** records a successful response from the receiver. The client controls when it displays a notification.
- [ChatGPT renews expiring subscriptions](https://developers.openai.com/plugins/build/mcp-events/#refresh-a-subscription) by calling `events/subscribe` again before `refreshBefore`. The updated deadline and `lastRenewedAt` appear after the request. The default lease is 30 days if the client omits `ttlMs`. Explicit durations range from one minute to one year. An explicit `ttlMs: null` grants no scheduled expiration. Revoking access, losing the OAuth grant, unlinking the account, or unsubscribing stops monitoring.
- If a stream stays in **reconnecting**, check the provider's sign-in and streaming proxy. A history reset, permanent webhook failure, or expired subscription can leave gaps. Use `search_emails` to review that period. An expired subscription must be created again. There is no MCP event replay.

For clients without push support, use `changes_since` once without a cursor. Keep the returned cursor per account, then pass it to subsequent calls. Process every page while `hasMoreChanges` is true and save the latest cursor. Changes cover **all folders**. Use `mailboxIds` from each summary and the Inbox ID from `list_mailboxes` to identify new inbox mail. If `resetRequired` is true, use `search_emails` to recover missed messages and continue from the returned checkpoint. The client stores the cursor and decides when to check.

### Sender aliases

JMAP Mail calls `Identity/get` when listing accounts and before creating or sending a draft. It can use the sender addresses [published by your mail server](https://stalw.art/docs/email/jmap/mail/). Catch-all addresses, forwarding addresses, and arbitrary plus addresses may be absent.

Recipient searches use message headers. For replies, `matchingIdentities` lists sender identities matching the original To, Cc, and any visible Bcc addresses. If several addresses match, specify which one to use.

## Permissions and data

- `mail.read` allows reading messages and attachments and subscribing to new mail. `mail.write` allows creating and editing drafts with files, changing flags, and moving messages. `mail.send` allows sending saved drafts. To let the agent draft replies for your review, leave sending disabled.
- JMAP Mail flags sending as an external action and instructs the agent to ask for confirmation. The dashboard does not prompt separately for each message. If the result is unclear, check your Sent folder before taking further action. JMAP Mail blocks repeat attempts for the same draft for up to seven days.
- OAuth codes are single-use. The server rotates MCP refresh tokens on use. Your password stays with your mail provider. JMAP Mail encrypts account details, profiles, client registrations, and grants in SQLite. It sends query results to the selected MCP client and does not cache message bodies.
- At `/accounts`, you can disconnect an account or revoke all MCP permissions. Disconnecting an account deletes its locally stored tokens. To revoke access at the provider as well, remove the authorization in the provider's connected app settings. Signing out of the dashboard ends only the browser session.
- Restrict access to proxy logs. Keep OAuth callback parameters, private message paths, Authorization headers, temporary file URLs, webhook secrets, and request bodies out of the logs. For backups, take a consistent SQLite snapshot including the write-ahead log (WAL), or stop the service before copying the volume.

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

The Stalwart integration test requires Docker. It starts a temporary Stalwart 1.3.0 instance on a random local port, creates two accounts under `example.test`, and signs in through the OAuth login form API. The MCP client checks profile isolation, token refresh, delivery between aliases, attachment round trips, versioned edits, forwarding, batch operations, change checkpoints and signed notifications. ChatGPT file downloads and webhook responses use test fixtures. The test removes the container when it finishes. No personal credentials are required.

Run `TEST_CHATGPT_CIMD=1 bun run test:stalwart` to use the live ChatGPT client document for the first connection and DCR for the second. Add `TEST_JMAP_IDLE=1` to verify that a 32-second idle period spans a heartbeat without any change queries, then confirm a signed webhook arrives for alias mail. Only the public metadata fetch goes to ChatGPT. The OAuth client and both mailboxes run locally.
