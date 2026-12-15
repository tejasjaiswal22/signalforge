# SignalForge

An open-source outbound engine for teams that want signal-based prospecting without a stack of SaaS tools. It finds companies with a real buying signal, scores their fit, helps you get a verified contact, and runs email sequences **from your own Gmail, Outlook or any SMTP/IMAP mailbox**. Replies are detected automatically and stop the sequence.

Run locally with one Node process and one SQLite file, or on Vercel with durable SQLite-compatible storage. Requires Node 22.5 or newer.

## What it does

| Stage | What happens |
|---|---|
| **Signal** | Add signals by hand or CSV, check a company's public Greenhouse / Lever / Ashby job boards for roles you care about, or discover companies from Hacker News hiring threads (free) and Exa web search (optional key). |
| **Score** | A transparent 0-100 fit score: signal strength and freshness (decays with a 21 day half-life), decision-maker title, ICP keywords, geography, company size. Every score shows its reasons. An optional AI fit check (Anthropic API) blends in at 30%. |
| **Contact** | Import contacts, or find an email through Apollo on demand. Only an address the provider calls *verified* is marked verified. A daily credit cap protects your balance. |
| **Sequence** | Multi-step sequences mixing automated email with manual LinkedIn and call tasks. Templates use `{{first_name\|there}}`, `{{company}}`, `{{signal}}`. A variable with no value blocks the send, so you cannot email "Saw this about Acme: ". |
| **Send** | From the connected mailbox, threaded as replies, inside your sending window, under a per-mailbox daily limit. Manual approval from the Queue by default; auto-send is opt-in. |
| **Learn** | Replies, unsubscribe requests and bounces are read back from the mailbox. Replies stop the sequence and move the lead. Unsubscribes and bounces go on a suppression list that is never emailed again. |
| **Agents** | A built-in MCP server (`/mcp`) lets Claude, Cursor or Codex drive all of the above. |

## Team CRM: from signal to deal

- **Accounts** group outbound leads by normalized domain when available, with a company-name fallback. One account can have several contacts and deals.
- From a lead, choose **Create / hand off deal**, assign a teammate, and set the next step. SignalForge captures the latest visible account signal and the source contact as they were at handoff, shares conversation snippets up to that point, and stops that lead’s active outbound sequences. A message already in flight may still complete.
- **Deals** track qualification, discovery, proposal, won, and lost. The creator can follow the handoff; the current owner or an admin can edit it. Stage and ownership updates are recorded in the deal history.
- The app is still **one workspace per installation**, not multi-client hosting. Use separate instances for separate clients.
- For an existing deployment, take a SQLite backup before upgrading (use a proper online backup, or stop the app first). CRM tables are added and backfilled on startup; legacy leads and sequences stay intact. Test on a copy before deploying on a production database.

CSV imports can include an optional **Signal Type** column (`funding`, `hiring`, `launch`, or `news`). Rows without a recognized type keep the existing manual-signal behavior.

## Safety rails (on by default)

- Verified emails only. Unverified, risky and invalid addresses are blocked unless an admin turns that off.
- No send without a signal when the template uses `{{signal}}`.
- Suppression list checked on every send. "Unsubscribe", "stop", "remove me" and similar replies add the address automatically.
- Plain-text email with a `List-Unsubscribe` header and an editable opt-out line.
- Per-mailbox daily limit (default 30), sending window with time zone, minimum gap between sends.
- Auto-send is **off**. You review each email in the Queue first.
- Mailbox tokens and passwords are encrypted at rest (AES-256-GCM, key derived from `APP_SECRET`).

If the provider outcome is uncertain, the send queue does not retry that step automatically. Check the connected mailbox’s Sent folder before stopping the enrollment.

## Quick start

```bash
git clone <your-repo-url> signalforge && cd signalforge
cp .env.example .env        # edit it, then export the variables or use a process manager
export $(grep -v '^#' .env | xargs)
npm start                   # http://localhost:3000
```

Open the app. The first account you create becomes the admin. Optional demo data: `npm run seed`.

Requires Node 22.5 or newer (uses the built-in `node:sqlite`).

## Deploy on Vercel

The Vercel configuration serves the public site and runs the API as a Node function. It deliberately never writes CRM data or encryption keys to the function filesystem.

1. Import this repository in Vercel as **Other** (not Next.js). Select Node.js **22.x** or newer, use the repo root, and leave the repository's routing and output settings intact. Do not override the output directory or use a Static-only preset.
2. In [Vercel Marketplace](https://vercel.com/marketplace/tursocloud), connect a Turso Cloud database to the SignalForge project. Confirm **TURSO_DATABASE_URL** and **TURSO_AUTH_TOKEN** exist in the deployment environment. Keep preview and production databases separate. A new database starts empty; if migrating real records, import a backup into the durable database before using the new deployment.
3. In Project Settings → Environment Variables, add **APP_SECRET** and **SETUP_TOKEN**, two distinct random strings. To generate each, run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` locally. Keep **APP_SECRET** stable for existing encrypted mailbox credentials, and keep both values out of Git and chat. Set **BASE_URL** to the public production URL if needed for OAuth; otherwise the app uses Vercel's supplied hostname.
4. Redeploy, check `/healthz` for `{"ok":true}`, then open the site and enter **SETUP_TOKEN** to create the first admin. Later sign-ins use your account password, not the setup token. No mailbox keys are needed to try leads, accounts, and deals.

### Continue with Google (passwordless team onboarding)

Create a separate Google Auth Platform **Web application** OAuth client for sign-in, with the external audience for regular Gmail accounts. Use only `openid email profile`; do not use the Gmail mailbox OAuth client. Set its authorized redirect URI to your public production URL plus `/auth/team-google/callback` (exact scheme and hostname).

Set these variables in Vercel **Production**:

- `SIGN_IN_MODE=google`
- `BASE_URL`: the exact HTTPS workspace URL used by teammates.
- `SIGN_IN_GOOGLE_CLIENT_ID` and `SIGN_IN_GOOGLE_CLIENT_SECRET`: the new identity-only client.
- `WORKSPACE_OWNER_EMAIL`: the exact Google email that can create the first admin on an empty workspace. Existing roles are not changed.

Keep the existing database variables and `APP_SECRET` unchanged. The admin adds approved Google emails in **Settings → Team**. Teammates open the workspace and select **Continue with Google**. No Resend, app passwords, setup tokens, or access to Gmail are required. Preview does not allow production Google sign-in. Legacy password endpoints are disabled in Google sign-in mode, so test the owner login before sharing the link.

The function does not run a background interval. Manual queue approval and **Sync now** in mailbox settings work without a cron job. To enable scheduled processing, set a strong **CRON_SECRET** and add a Vercel Cron entry for `/api/cron` with a schedule supported by your plan. Outbound auto-send remains separately opt-in. Do not expect minute-by-minute processing on a daily schedule.

## Connect your mailbox

Replies are read from the mailbox you send from, so connect the one you actually use.

### Gmail (one click, after a 10 minute setup)

1. Google Cloud Console: create a project, enable the **Gmail API**.
2. OAuth consent screen: add the scopes `gmail.send` and `gmail.readonly`.
3. Credentials: create an **OAuth client ID**, type *Web application*. Authorized redirect URI: `{BASE_URL}/auth/google/callback`.
4. Put the client ID and secret in `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.

Two Google rules to know about. These scopes are classed as *restricted*. If you use Google Workspace, set the user type to **Internal** and you are done. Otherwise, a consent screen left in **Testing** makes refresh tokens expire after 7 days, so publish it to production; without Google's verification it works for up to 100 users and shows an "unverified app" warning that you click through. Check Google's current policy before relying on this for a team.

### Outlook / Microsoft 365

1. Entra admin center (portal.azure.com), App registrations, New registration. Supported account types: *any organizational directory and personal Microsoft accounts*. Redirect URI (Web): `{BASE_URL}/auth/outlook/callback`.
2. API permissions, Microsoft Graph, *Delegated*: `Mail.Send`, `Mail.Read`, `User.Read`, `offline_access`.
3. Certificates and secrets: create a client secret.
4. Set `MS_CLIENT_ID` and `MS_CLIENT_SECRET` (and `MS_TENANT` if you want to restrict to one tenant).

Some company tenants require an admin to approve the app. That is Microsoft's policy, not a bug.

### Anything else: SMTP + IMAP

Zoho, Fastmail, Yahoo, your own domain, or Outlook/Gmail with an app password. Settings, Connect other email. Credentials are verified before they are saved. Limitation: bounce notices are not auto-detected over IMAP (headers only), so bounces on these mailboxes need a manual "invalid" mark.

## Deploy

SignalForge needs a persistent disk for its SQLite file and a public HTTPS URL for OAuth.

**Docker**
```bash
docker build -t signalforge .
docker run -d -p 3000:3000 -v signalforge-data:/data \
  -e BASE_URL=https://your-domain.com -e APP_SECRET=$(openssl rand -hex 32) \
  -e GOOGLE_CLIENT_ID=... -e GOOGLE_CLIENT_SECRET=... signalforge
```

**Render**: connect the repo, use the included `render.yaml` (Blueprint). Set `BASE_URL` to your service URL. A disk requires a paid instance.

**Railway / Fly.io**: deploy the Dockerfile, mount a volume at `/data`, set the env vars above.

Keep `APP_SECRET` stable. Changing it makes stored mailbox credentials unreadable (you would reconnect mailboxes). Back up `DATA_DIR/app.db`. Run a single instance: the scheduler and SQLite assume one process.

## MCP server

`POST /mcp` speaks MCP over Streamable HTTP with a Bearer key (Settings, API keys).

```bash
claude mcp add --transport http signalforge https://your-domain.com/mcp \
  --header "Authorization: Bearer sf_..."
```

Tools: `get_setup_status`, `list_leads`, `add_lead`, `add_signal`, `score_lead`, `detect_hiring_signals`, `discover_signals`, `enrich_lead`, `enroll_lead`, `get_queue`, `send_queue_item`. Mailbox connection and settings stay in the web app on purpose.

## Configuration

See `.env.example`. Everything intelligence-related is optional:

| Variable | Enables |
|---|---|
| `ANTHROPIC_API_KEY` | AI fit check |
| `EXA_API_KEY` | Web-wide signal discovery |
| `APOLLO_API_KEY` | Contact enrichment (1 credit per match) |

Hacker News discovery and job-board hiring signals need no key.

## Roles

The first user is an admin. Admins see everything, edit settings, and add teammates. Reps see their own leads plus unassigned ones, and use only their own mailboxes.

## Tests

```bash
npm test
```

Unit tests plus end-to-end tests that boot the real server against mock Google, Microsoft, SMTP and IMAP servers: OAuth round trip, token refresh, threaded sends, reply detection, unsubscribe, bounces, MCP, roles and the scheduler.

## Honest limitations

- The OAuth flows, Gmail API, Graph API, Apollo and Exa calls are verified against mocks that follow the documented API shapes. Run one real send to yourself (Settings, Send test) before trusting a new mailbox, and report any provider response that differs.
- Reply and bounce detection polls every 5 minutes while the server runs. It is not push-based.
- An out-of-office auto-reply counts as a reply and stops the sequence. Review those in the lead timeline.
- LinkedIn steps are manual tasks. SignalForge does not automate LinkedIn, which would violate its terms.
- Single-process, SQLite. Fine for a team doing thousands of leads. Not built for multi-region scale.
- Cold email is regulated (CAN-SPAM, GDPR, CASL and others). Honest sender details, a working opt-out and respecting it are on you. This tool gives you the rails, not legal advice.

## License

MIT
