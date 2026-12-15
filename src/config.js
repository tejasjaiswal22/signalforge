import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// On Vercel, no durable state or encryption key may depend on the function filesystem.
export function remoteDatabaseConfig(e = process.env) {
  const validUrl = (() => {
    try { return ['libsql:', 'https:'].includes(new URL(e.TURSO_DATABASE_URL).protocol); }
    catch { return false; }
  })();
  const missing = [];
  if (!validUrl) missing.push('TURSO_DATABASE_URL');
  if (!e.TURSO_AUTH_TOKEN?.trim()) missing.push('TURSO_AUTH_TOKEN');
  if (!e.APP_SECRET || e.APP_SECRET.length < 32 || e.APP_SECRET.startsWith('change-me')) missing.push('APP_SECRET');
  if (missing.length) throw Object.assign(new Error('Configure the required project environment variables'), { code:'SF_CONFIG_MISSING', missing });
  return { url:e.TURSO_DATABASE_URL, authToken:e.TURSO_AUTH_TOKEN };
}

// Read lazily so tests can change env between runs.
export function cfg() {
  const e = process.env;
  const port = Number(e.PORT || 3000);
  const dataDir = path.resolve(e.DATA_DIR || 'data');
  const vercel = e.VERCEL === '1';
  if (!vercel) fs.mkdirSync(dataDir, { recursive: true });
  let secret = e.APP_SECRET;
  if (!vercel && (!secret || secret.startsWith('change-me'))) {
    const f = path.join(dataDir, 'secret.key');
    if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    secret = fs.readFileSync(f, 'utf8').trim();
  }
  const host = e.VERCEL_ENV === 'preview'
    ? e.VERCEL_URL
    : e.VERCEL_PROJECT_PRODUCTION_URL || e.VERCEL_URL;
  return {
    port,
    vercel,
    setupToken: e.SETUP_TOKEN,
    teamGoogle: {
      enabled: e.SIGN_IN_MODE === 'google',
      id: e.SIGN_IN_GOOGLE_CLIENT_ID?.trim(),
      secret: e.SIGN_IN_GOOGLE_CLIENT_SECRET?.trim(),
      owner: e.WORKSPACE_OWNER_EMAIL?.trim().toLowerCase(),
      explicitUrl: !!e.BASE_URL,
      auth: (!vercel && e.SIGN_IN_GOOGLE_AUTH_URL) || 'https://accounts.google.com/o/oauth2/v2/auth',
      token: (!vercel && e.SIGN_IN_GOOGLE_TOKEN_URL) || 'https://oauth2.googleapis.com/token',
    },
    baseUrl: (e.BASE_URL || (vercel && host ? `https://${host}` : `http://localhost:${port}`)).replace(/\/$/, ''),
    dataDir,
    secret,
    google: {
      id: e.GOOGLE_CLIENT_ID, secret: e.GOOGLE_CLIENT_SECRET,
      authUrl: e.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: e.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token',
      api: e.GMAIL_API || 'https://gmail.googleapis.com/gmail/v1/users/me',
      userinfo: e.GOOGLE_USERINFO || 'https://openidconnect.googleapis.com/v1/userinfo',
    },
    ms: {
      id: e.MS_CLIENT_ID, secret: e.MS_CLIENT_SECRET, tenant: e.MS_TENANT || 'common',
      authBase: e.MS_AUTH_BASE || 'https://login.microsoftonline.com',
      api: e.GRAPH_API || 'https://graph.microsoft.com/v1.0',
    },
    anthropic: { key: e.ANTHROPIC_API_KEY, model: e.ANTHROPIC_MODEL || 'claude-sonnet-5-5', url: e.ANTHROPIC_URL || 'https://api.anthropic.com/v1/messages' },
    exa: { key: e.EXA_API_KEY, url: e.EXA_URL || 'https://api.exa.ai/search' },
    apollo: { key: e.APOLLO_API_KEY, url: e.APOLLO_URL || 'https://api.apollo.io/api/v1/people/match' },
    hnUrl: e.HN_URL || 'https://hn.algolia.com/api/v1/search_by_date',
    atsBase: {
      greenhouse: e.GREENHOUSE_URL || 'https://boards-api.greenhouse.io/v1/boards',
      lever: e.LEVER_URL || 'https://api.lever.co/v0/postings',
      ashby: e.ASHBY_URL || 'https://api.ashbyhq.com/posting-api/job-board',
    },
    schedulerMs: Number(e.SCHEDULER_MS || 60000),
  };
}
