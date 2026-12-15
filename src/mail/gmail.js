import { http, buildMime, newMessageId, addrOf } from './util.js';

export const SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly',
];

export function authUrl(c, state) {
  const q = new URLSearchParams({
    client_id: c.google.id, redirect_uri: `${c.baseUrl}/auth/google/callback`, response_type: 'code',
    scope: SCOPES.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  });
  return `${c.google.authUrl}?${q}`;
}

export async function exchange(c, code) {
  const t = await http(c.google.tokenUrl, { method: 'POST', form: {
    code, client_id: c.google.id, client_secret: c.google.secret,
    redirect_uri: `${c.baseUrl}/auth/google/callback`, grant_type: 'authorization_code' } });
  const me = await http(c.google.userinfo, { headers: { authorization: `Bearer ${t.access_token}` } });
  if (!t.refresh_token) throw new Error('Google returned no refresh token. Remove SignalForge at myaccount.google.com/permissions and connect again.');
  return { email: String(me.email).toLowerCase(), name: me.name || '', secret: { access_token: t.access_token, refresh_token: t.refresh_token, expiry: Date.now() + (t.expires_in || 3600) * 1000 } };
}

async function access(c, acct) {
  const s = acct.secret;
  if (s.expiry > Date.now() + 60000) return s.access_token;
  const t = await http(c.google.tokenUrl, { method: 'POST', form: {
    client_id: c.google.id, client_secret: c.google.secret, refresh_token: s.refresh_token, grant_type: 'refresh_token' } });
  acct.secret = { ...s, access_token: t.access_token, expiry: Date.now() + (t.expires_in || 3600) * 1000 };
  acct.save(acct.secret);
  return t.access_token;
}

const api = async (c, acct, path, opts = {}) =>
  http(`${c.google.api}${path}`, { ...opts, headers: { authorization: `Bearer ${await access(c, acct)}` } });

export async function send(c, acct, m) {
  const messageId = newMessageId(acct.email);
  const raw = Buffer.from(buildMime({
    from: acct.email, fromName: m.fromName, to: m.to, subject: m.subject, text: m.text, messageId,
    inReplyTo: m.thread?.rfcId, references: m.thread?.rfcId, listUnsubscribe: acct.email,
  })).toString('base64url');
  const r = await api(c, acct, '/messages/send', { method: 'POST', json: { raw, ...(m.thread?.threadId ? { threadId: m.thread.threadId } : {}) } });
  // Gmail may rewrite Message-ID; read back the real one so follow-ups thread correctly.
  let rfcId = messageId;
  try {
    const meta = await api(c, acct, `/messages/${r.id}?format=metadata&metadataHeaders=Message-ID`);
    rfcId = meta.payload?.headers?.find((h) => h.name.toLowerCase() === 'message-id')?.value || messageId;
  } catch { /* keep generated id */ }
  return { providerId: r.id, threadId: r.threadId, rfcId };
}

const hdr = (msg, n) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === n)?.value || '';

// Returns inbound messages from any of `emails` since `since` (ms), plus bounce notices that mention them.
export async function inbound(c, acct, emails, since) {
  const after = Math.floor(since / 1000);
  const replies = [];
  const bounces = new Set();
  const lower = emails.map((e) => e.toLowerCase());
  const fetchMeta = async (id) => api(c, acct, `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Message-ID`);
  for (let i = 0; i < emails.length; i += 20) {
    const q = `in:inbox after:${after} (${emails.slice(i, i + 20).map((e) => `from:${e}`).join(' OR ')})`;
    const list = await api(c, acct, `/messages?q=${encodeURIComponent(q)}&maxResults=50`);
    for (const { id } of list.messages || []) {
      const m = await fetchMeta(id);
      replies.push({ id, threadId: m.threadId, from: addrOf(hdr(m, 'from')), subject: hdr(m, 'subject'), snippet: m.snippet || '', at: Number(m.internalDate) || Date.now() });
    }
  }
  const bq = `in:inbox after:${after} (from:mailer-daemon OR from:postmaster)`;
  const bl = await api(c, acct, `/messages?q=${encodeURIComponent(bq)}&maxResults=50`);
  for (const { id } of bl.messages || []) {
    const m = await fetchMeta(id);
    const text = `${m.snippet || ''} ${hdr(m, 'subject')}`.toLowerCase();
    for (const e of lower) if (text.includes(e)) bounces.add(e);
  }
  return { replies, bounces: [...bounces] };
}
