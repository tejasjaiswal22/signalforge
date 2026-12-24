# SignalForge

An open-source outbound engine for teams that want signal-based prospecting without a stack of SaaS tools. It finds companies with a real buying signal, scores their fit, helps you get a verified contact, and runs email sequences **from your own Gmail, Outlook or any SMTP/IMAP mailbox**. Replies are detected automatically and stop the sequence.

Run locally with one Node process and one SQLite file, or on Vercel with durable SQLite-compatible storage. Requires Node 22.5 or newer.

## Sign up for a private CRM

[Create your workspace](https://signalforge-kappa.vercel.app/?signup=1) or [sign in](https://signalforge-kappa.vercel.app/). Choose an email and password. Each signup starts with an empty CRM and is the administrator of that workspace only. The email is a login identifier. There is no email verification or automated password recovery. Save your password securely.

Open Settings to add teammates. Each email can have one self-service login. Ask teammates to change temporary passwords under Settings. Leads, accounts, deals, notes, routing rules, fit settings, sequence drafts and activity are stored on the server. CRM data survives closing the tab and signing in elsewhere. Filters saved as views stay in that browser.

Each private workspace uses an isolated SQLite database per request with a versioned snapshot saved in the configured database. Writes check the revision to avoid overwriting concurrent edits. The small-team version limits each workspace to 1.5 MB of serialized records and CSV imports to 350 KB per batch. Use the dedicated installation for larger datasets, real sending, live enrichment, provider credits and MCP. New signups have no access to installation secrets or resources. The first installation administrator still requires the private setup link when configured. Once initialized, the dedicated login is at `/?outbound=1`.

The optional `/demo.html` page is separate. It uses fictional data stored in a single browser tab.

- **My work** brings together personal follow-ups, open opportunities, replies and new leads with signals. Due dates use your browser's local calendar. The lead widgets include unassigned leads.
- **Routing** lets admins assign new leads to a teammate by signal type. A new record without a matching rule stays with its creator. Reimports keep existing owners. The lead owner is suggested for the deal handoff and can be changed.
- **Leads** supports search, fit and verification filters, CSV import/export and sequence previews using the lead's context. Use **Create / hand off deal** from a lead to carry over the original signal. Team saved views stay in that browser. In private workspaces, filters, search and export cover all visible leads. The table shows 50 at a time. Select up to 100 to change their manual stage or assign an owner as an admin.
- **Search** opens with Ctrl+K or Cmd+K and finds leads, accounts, deals and tasks across the workspace. My work has a Refresh button for changes made by teammates.
- **Tasks** can stand alone or link to a lead or deal. Click a title to edit it. Today, overdue and upcoming follow your local calendar. Snooze moves a due task to tomorrow. Admins can assign work to teammates with access to the record. If access changes, an admin can reassign linked tasks. Deleting a lead removes its linked tasks.
- **Import CSV** includes a Clay template and column mapping. Assign each email its matching verification status. The fallback uses the best provided status in order of verified, unknown, risky and invalid, preferring the primary on ties. This runs against supplied data without calling a provider. Review duplicates and skipped rows, then choose to fill gaps or skip existing leads.
- **Sequences** includes an editable starter template and a Clay prompt builder. First-touch review requires a new lead, a marked verified address, a name, a company and a buying signal. Leads with deals or opt-outs are excluded. Review copy in the lead drawer. Private workspaces do not send messages.
- **Settings** shows storage usage. Admins can download workspace JSON with the team directory and records. Keep it private. There is no automated restore.
- **Deals** supports board and table views, drag and drop, owner filters, notes and overdue or unscheduled next steps. A stale deal has gone 14 days without a deal update. A past close date is tracked separately. The owner or an admin can edit a deal or log a note.
- **Reports** shows pipeline, wins and outcomes by buying signal. Unknown amounts do not contribute to totals. Amounts stay in their original currencies. Win rate is wins divided by all closed deals. The monthly figure includes open deals expected to close from today through month-end.

The dedicated outbound installation still uses the protected owner setup described below. Team routing starts empty. No mailbox or paid enrichment provider is required for CRM features.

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
- The connected outbound engine is **one installation per team**. Use separate installations for clients that need sending or provider access.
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

Open the app. For a local installation without a setup token the first installation account becomes the admin. For a separate private CRM use `/?signup=1`. Optional demo data: `npm run seed`.

Requires Node 22.5 or newer (uses the built-in `node:sqlite`).

## Deploy on Vercel

The Vercel configuration serves the public site and runs the API as a Node function. It deliberately never writes CRM data or encryption keys to the function filesystem.

1. Import this repository in Vercel as **Other** (not Next.js). Select Node.js **22.x** or newer, use the repo root, and leave the repository's routing and output settings intact. Do not override the output directory or use a Static-only preset.
2. In [Vercel Marketplace](https://vercel.com/marketplace/tursocloud), connect a Turso Cloud database to the SignalForge project. Confirm **TURSO_DATABASE_URL** and **TURSO_AUTH_TOKEN** exist in the deployment environment. Keep preview and production databases separate. A new database starts empty; if migrating real records, import a backup into the durable database before using the new deployment.
3. In Project Settings → Environment Variables, add **APP_SECRET** and **SETUP_TOKEN**, two distinct random strings. To generate each, run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` locally. Keep **APP_SECRET** stable for existing encrypted mailbox credentials, and keep both values out of Git and chat. Set **BASE_URL** to the public production URL if needed for OAuth; otherwise the app uses Vercel's supplied hostname.
4. Redeploy, check `/healthz` for `{"ok":true}`, then open the private setup link: the site homepage followed by `#admin-setup=<URL-encoded SETUP_TOKEN>`. Use it only in the workspace owner’s browser; do not post it in Git or chat. The browser removes the fragment as soon as the app loads. The owner chooses a password and the link stops working once the first admin is created. Later sign-ins use your account password, not the setup token. No mailbox keys are needed to try leads, accounts, and deals.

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
