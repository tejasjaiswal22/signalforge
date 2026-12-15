import crypto from 'node:crypto';

const enc2047 = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const wrap = (b64) => b64.replace(/(.{76})/g, '$1\r\n');

export function newMessageId(email) {
  const dom = String(email).split('@')[1] || 'localhost';
  return `<${crypto.randomUUID()}@${dom}>`;
}

// Builds an RFC 5322 message. Plain text only: cold email lands better as text.
export function buildMime({ from, fromName, to, subject, text, messageId, inReplyTo, references, listUnsubscribe }) {
  const h = [
    `From: ${fromName ? `${enc2047(fromName)} <${from}>` : from}`,
    `To: ${to}`,
    `Subject: ${enc2047(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  if (inReplyTo) h.push(`In-Reply-To: ${inReplyTo}`);
  if (references) h.push(`References: ${references}`);
  if (listUnsubscribe) h.push(`List-Unsubscribe: <mailto:${listUnsubscribe}?subject=unsubscribe>`);
  return `${h.join('\r\n')}\r\n\r\n${wrap(Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64'))}\r\n`;
}

export async function http(url, { method = 'GET', headers = {}, body, form, json, timeoutMs = 15000 } = {}) {
  const h = { ...headers };
  let b = body;
  if (form) { b = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
  if (json !== undefined) { b = JSON.stringify(json); h['content-type'] = 'application/json'; }
  const res = await fetch(url, { method, headers: h, body: b, signal: AbortSignal.timeout(timeoutMs) });
  const txt = await res.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  if (!res.ok) {
    const msg = (data && (data.error?.message || data.error_description || data.error)) || txt.slice(0, 200) || res.statusText;
    const err = new Error(`${res.status} ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`);
    err.upstream = res.status; // never `status`: a provider 401 must not look like our user being signed out
    throw err;
  }
  return data;
}

export const addrOf = (s) => (String(s || '').match(/<([^>]+)>/)?.[1] || String(s || '')).trim().toLowerCase();

// Local-part dots and +tags are ignored for gmail-style addresses when matching replies.
export function emailKey(e) {
  const [l, d] = String(e || '').toLowerCase().trim().split('@');
  if (!d) return '';
  if (d === 'gmail.com' || d === 'googlemail.com') return `${l.split('+')[0].replace(/\./g, '')}@gmail.com`;
  return `${l.split('+')[0]}@${d}`;
}
