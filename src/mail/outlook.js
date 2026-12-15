import { http, addrOf } from './util.js';

export const SCOPES = ['offline_access', 'openid', 'email', 'User.Read', 'Mail.Send', 'Mail.Read'];
const base = (c) => `${c.ms.authBase}/${c.ms.tenant}/oauth2/v2.0`;

export function authUrl(c, state) {
  const q = new URLSearchParams({
    client_id: c.ms.id, response_type: 'code', redirect_uri: `${c.baseUrl}/auth/outlook/callback`,
    response_mode: 'query', scope: SCOPES.join(' '), state, prompt: 'select_account',
  });
  return `${base(c)}/authorize?${q}`;
}

export async function exchange(c, code) {
  const t = await http(`${base(c)}/token`, { method: 'POST', form: {
    client_id: c.ms.id, client_secret: c.ms.secret, code, grant_type: 'authorization_code',
    redirect_uri: `${c.baseUrl}/auth/outlook/callback`, scope: SCOPES.join(' ') } });
  const me = await http(`${c.ms.api}/me?$select=mail,userPrincipalName,displayName`, { headers: { authorization: `Bearer ${t.access_token}` } });
  return { email: String(me.mail || me.userPrincipalName).toLowerCase(), name: me.displayName || '', secret: { access_token: t.access_token, refresh_token: t.refresh_token, expiry: Date.now() + (t.expires_in || 3600) * 1000 } };
}

async function access(c, acct) {
  const s = acct.secret;
  if (s.expiry > Date.now() + 60000) return s.access_token;
  const t = await http(`${base(c)}/token`, { method: 'POST', form: {
    client_id: c.ms.id, client_secret: c.ms.secret, refresh_token: s.refresh_token, grant_type: 'refresh_token', scope: SCOPES.join(' ') } });
  acct.secret = { ...s, access_token: t.access_token, refresh_token: t.refresh_token || s.refresh_token, expiry: Date.now() + (t.expires_in || 3600) * 1000 };
  acct.save(acct.secret);
  return t.access_token;
}

const api = async (c, acct, path, opts = {}) =>
  http(path.startsWith('http') ? path : `${c.ms.api}${path}`, {
    ...opts, headers: { authorization: `Bearer ${await access(c, acct)}`, Prefer: 'IdType="ImmutableId"' } });

const rcpt = (a) => [{ emailAddress: { address: a } }];

export async function send(c, acct, m) {
  if (m.thread?.providerId) {
    // Threaded follow-up: reply to our last message so Outlook/Exchange keep the conversation.
    const d = await api(c, acct, `/me/messages/${encodeURIComponent(m.thread.providerId)}/createReply`, { method: 'POST', json: {} });
    await api(c, acct, `/me/messages/${encodeURIComponent(d.id)}`, { method: 'PATCH', json: {
      body: { contentType: 'Text', content: m.text }, toRecipients: rcpt(m.to), ccRecipients: [] } });
    await api(c, acct, `/me/messages/${encodeURIComponent(d.id)}/send`, { method: 'POST', json: {} });
    return { providerId: d.id, threadId: d.conversationId || m.thread.threadId, rfcId: null };
  }
  const d = await api(c, acct, '/me/messages', { method: 'POST', json: {
    subject: m.subject, body: { contentType: 'Text', content: m.text }, toRecipients: rcpt(m.to) } });
  await api(c, acct, `/me/messages/${encodeURIComponent(d.id)}/send`, { method: 'POST', json: {} });
  return { providerId: d.id, threadId: d.conversationId, rfcId: d.internetMessageId || null };
}

export async function inbound(c, acct, emails, since) {
  const want = new Set(emails.map((e) => e.toLowerCase()));
  const replies = [];
  const bounces = new Set();
  let url = `/me/mailFolders/inbox/messages?$filter=${encodeURIComponent(`receivedDateTime ge ${new Date(since).toISOString()}`)}&$select=id,conversationId,from,subject,bodyPreview,receivedDateTime&$top=100`;
  for (let page = 0; url && page < 10; page++) {
    const r = await api(c, acct, url);
    for (const m of r.value || []) {
      const from = addrOf(m.from?.emailAddress?.address);
      const at = Date.parse(m.receivedDateTime) || Date.now();
      if (want.has(from)) replies.push({ id: m.id, threadId: m.conversationId, from, subject: m.subject || '', snippet: m.bodyPreview || '', at });
      else if (/postmaster|mailer-daemon/.test(from) || /undeliverable|delivery has failed|delivery status/i.test(m.subject || '')) {
        const text = `${m.bodyPreview || ''} ${m.subject || ''}`.toLowerCase();
        for (const e of want) if (text.includes(e)) bounces.add(e);
      }
    }
    url = r['@odata.nextLink'] || null;
  }
  return { replies, bounces: [...bounces] };
}
