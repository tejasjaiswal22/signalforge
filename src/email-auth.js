import { get, run, tx, now } from './db.js';
import { sha256, token } from './crypto.js';
import { validEmail } from './leads.js';

const maxAge = 15 * 60_000;
const day = 86_400_000;
const fail = (status, message) => Object.assign(new Error(message), { status });
const badLink = () => fail(400, 'This link is invalid, expired, or already used. Request a new sign-in link.');
export const cleanEmail = (s) => typeof s === 'string' ? s.trim().toLowerCase() : '';
export const cleanName = (s) => typeof s === 'string' ? s.trim().slice(0, 100) : '';
export const emailOk = (email) => email.length <= 254 && validEmail(email);

function mailOrigin(c) {
  const origin = new URL(c.baseUrl);
  if (c.vercel && origin.protocol !== 'https:') throw new Error('Secure origin required');
  return new URL('/', origin);
}
export function mailReady(c) {
  return !!(c.authMailer.key && c.authMailer.from && emailOk(c.authMailer.owner)) &&
    (!c.vercel || process.env.VERCEL_ENV !== 'preview');
}
function approved(c, email) {
  return get('SELECT * FROM users WHERE email=?', email) ||
    (email === c.authMailer.owner && !get('SELECT 1 FROM users') ? { owner: true } : null);
}
export async function requestLink(c, body) {
  if (!mailReady(c)) throw fail(503, 'Email sign-in is not ready. Contact your workspace admin.');
  const email = cleanEmail(body.email), name = cleanName(body.name);
  if (!emailOk(email)) throw fail(400, 'Enter a valid email address.');
  const link = mailOrigin(c);
  const plain = token(), digest = sha256(plain), t = now();
  if (!approved(c, email)) return { ok: true };
  const issue = tx(() => {
    if (!approved(c, email)) return false;
    if (get('SELECT 1 FROM email_signins WHERE email=? AND created_at>?', email, t - 60_000)) return false;
    if (get('SELECT COUNT(*) AS n FROM email_signins WHERE email=? AND created_at>?', email, t - day).n >= 5) return false;
    if (get('SELECT COUNT(*) AS n FROM email_signins WHERE created_at>?', t - day).n >= 95) return false;
    run('DELETE FROM email_signins WHERE created_at<=?', t - day);
    run('INSERT INTO email_signins(token_hash,email,name,created_at,expires_at) VALUES(?,?,?,?,?)', digest, email, name, t, t + maxAge);
    return true;
  });
  if (!issue) return { ok: true };
  link.hash = 'sign-in=' + plain;
  // The token is in a fragment so the initial page load won't log it. Never
  // send provider responses, authorization headers, or the token to logs.
  try {
    const sent = await fetch(c.authMailer.api, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + c.authMailer.key, 'content-type': 'application/json',
        'idempotency-key': 'signalforge-signin-' + digest },
      body: JSON.stringify({ from: c.authMailer.from, to: [email], subject: 'Sign in to SignalForge',
        text: 'Open this link to sign in to SignalForge:\n\n' + link.href +
          '\n\nIt expires in 15 minutes. If you did not request it, ignore this email.' }),
      redirect: 'error',
      signal: AbortSignal.timeout(7000),
    });
    if (!sent.ok) console.error('[email-auth] Sign-in delivery rejected:', sent.status);
  } catch { console.error('[email-auth] Sign-in delivery unavailable'); }
  return { ok: true };
}
function findLink(c, plain) {
  if (!mailReady(c) || typeof plain !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(plain)) throw badLink();
  const row = get('SELECT * FROM email_signins WHERE token_hash=? AND used_at IS NULL AND expires_at>?', sha256(plain), now());
  if (!row || !approved(c, row.email)) throw badLink();
  return row;
}
export function inspectLink(c, plain) { return { email: findLink(c, plain).email }; }

export function redeemLink(c, body, createSession) {
  return tx(() => {
    const row = findLink(c, body.token);
    // Match the account the user reviewed before authenticating.
    if (row.email !== cleanEmail(body.email)) throw badLink();
    const member = approved(c, row.email);
    if (!run('UPDATE email_signins SET used_at=? WHERE token_hash=? AND used_at IS NULL', now(), row.token_hash).changes)
      throw badLink();
    let id = member.id;
    if (member.owner) {
      id = Number(run('INSERT INTO users(email,name,pass_hash,role,created_at) VALUES(?,?,?,?,?)',
        row.email, row.name || row.email.split('@')[0], '!', 'admin', now()).lastInsertRowid);
    } else if (!member.name && row.name) {
      run("UPDATE users SET name=? WHERE id=? AND COALESCE(name,'')=''", row.name, id);
    }
    // Outstanding links for this mailbox no longer work after any one is used.
    run('UPDATE email_signins SET used_at=? WHERE email=? AND used_at IS NULL', now(), row.email);
    return createSession(id);
  });
}
