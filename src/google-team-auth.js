import { createHash, timingSafeEqual } from 'node:crypto';
import { get, run, tx, now } from './db.js';
import { token } from './crypto.js';
import { validEmail } from './leads.js';

export const callback = '/auth/team-google/callback';
const cookiePath = '/auth/team-google';
const nameOf = (s) => typeof s === 'string' ? s.trim().slice(0, 100) : '';
export const emailOf = (s) => typeof s === 'string' ? s.trim().toLowerCase() : '';
export const validTeamEmail = (email) => email.length <= 254 && validEmail(email);
const error = (tag) => Object.assign(new Error('Team sign-in could not be completed.'), { tag });
const encoded = (s) => /^[A-Za-z0-9_-]{43}$/.test(s ?? '');
const same = (a, b) => encoded(a) && encoded(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function redirectUri(c) {
  const u = new URL(c.baseUrl);
  if (u.username || u.password || u.search || u.hash || u.pathname !== '/') throw error('not-ready');
  if (c.vercel && (!c.teamGoogle.explicitUrl || u.protocol !== 'https:' || process.env.VERCEL_ENV === 'preview'))
    throw error('not-ready');
  return new URL(callback, u).href;
}

export function ready(c) {
  const g = c.teamGoogle;
  if (!g.enabled || !g.id || !g.secret || !validTeamEmail(g.owner || '')) return false;
  try { redirectUri(c); return true; } catch { return false; }
}
const oauthCookie = (c, value, age) => 'sf_team_oauth=' + value + '; HttpOnly; SameSite=Lax; Path=' + cookiePath +
  '; Max-Age=' + age + (c.baseUrl.startsWith('https://') ? '; Secure' : '');
export const clear = (c) => oauthCookie(c, '', 0);

export function start(c) {
  if (!ready(c)) throw error('not-ready');
  const state = token(), verifier = token(), nonce = token();
  const auth = new URL(c.teamGoogle.auth);
  auth.search = new URLSearchParams({
    client_id: c.teamGoogle.id, redirect_uri: redirectUri(c), response_type:'code',
    scope:'openid email profile', prompt:'select_account', state, nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method:'S256',
  });
  return { location:auth.href, cookie:oauthCookie(c, [state,verifier,nonce].join('.'), 600) };
}

export async function authenticateGoogle(c, query, cookie) {
  if (!ready(c)) throw error('not-ready');
  const [state, verifier, nonce, ...extra] = String(cookie || '').split('.');
  if (extra.length || !same(state, query.get('state')) || !encoded(verifier) || !encoded(nonce)) throw error('retry');
  const code = query.get('code');
  if (!code || query.has('error') || code.length > 4096) throw error('retry');
  let value;
  try {
    const response = await fetch(c.teamGoogle.token, {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      body:new URLSearchParams({ client_id:c.teamGoogle.id, client_secret:c.teamGoogle.secret,
        code, code_verifier:verifier, grant_type:'authorization_code', redirect_uri:redirectUri(c) }),
    });
    if (!response.ok) throw error('retry');
    value = await response.json();
  } catch { throw error('retry'); }
  let claims;
  try {
    // This token comes directly from Google's configured token endpoint over TLS,
    // not from the browser. Google's OIDC code flow permits TLS server validation
    // for this exchange; verify the issuer, audience, expiration and bound nonce.
    const pieces = value.id_token.split('.');
    if (pieces.length !== 3 || !pieces[2]) throw error('retry');
    claims = JSON.parse(Buffer.from(pieces[1], 'base64url'));
  } catch { throw error('retry'); }
  if (!claims || !['accounts.google.com','https://accounts.google.com'].includes(claims.iss) ||
    claims.aud !== c.teamGoogle.id || (claims.azp && claims.azp !== c.teamGoogle.id) ||
    !Number.isFinite(claims.exp) || claims.exp <= Math.floor(now()/1000) || !same(nonce, claims.nonce) ||
    typeof claims.sub !== 'string' || !/^[!-~]{1,255}$/.test(claims.sub)) throw error('retry');
  const email = emailOf(claims.email);
  if (!validTeamEmail(email) || claims.email_verified !== true ||
    (!email.endsWith('@gmail.com') && !(typeof claims.hd === 'string' && claims.hd.length > 0)))
    throw error('not-approved');
  return { subject:claims.sub, email, name:nameOf(claims.name) };
}

export function establish(c, profile, makeSession) {
  return tx(() => {
    const identity = get('SELECT user_id FROM team_google_identities WHERE subject=?', profile.subject);
    let account = get('SELECT id,email,name FROM users WHERE email=?', profile.email);
    if (identity && identity.user_id !== account?.id) throw error('not-approved');
    if (!account) {
      if (profile.email !== c.teamGoogle.owner || get('SELECT 1 FROM users')) throw error('not-approved');
      const id = Number(run('INSERT INTO users(email,name,pass_hash,role,created_at) VALUES(?,?,?,?,?)',
        profile.email, profile.name || profile.email.split('@')[0], '!', 'admin', now()).lastInsertRowid);
      account = {id};
    }
    const bound = get('SELECT subject FROM team_google_identities WHERE user_id=?', account.id);
    if (bound && bound.subject !== profile.subject) throw error('not-approved');
    if (!bound) run('INSERT INTO team_google_identities(subject,user_id) VALUES(?,?)', profile.subject, account.id);
    if (!account.name && profile.name) run("UPDATE users SET name=? WHERE id=? AND COALESCE(name,'')=''", profile.name, account.id);
    return makeSession(account.id);
  });
}
