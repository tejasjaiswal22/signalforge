import { cfg } from '../config.js';
import { seal, unseal } from '../crypto.js';
import { run, get } from '../db.js';
import * as gmail from './gmail.js';
import * as outlook from './outlook.js';
import * as smtp from './imap-smtp.js';

export const providers = { gmail, outlook, smtp };

// Wraps a mailbox row with decrypted credentials and a token-refresh persister.
export function account(mb) {
  const c = cfg();
  const acct = { id: mb.id, email: mb.email, provider: mb.provider, secret: unseal(mb.secret_enc, c.secret) };
  acct.save = (secret) => run('UPDATE mailboxes SET secret_enc=? WHERE id=?', seal(secret, c.secret), mb.id);
  return acct;
}

export async function sendVia(mb, msg) {
  return providers[mb.provider].send(cfg(), account(mb), msg);
}
export async function inboundVia(mb, emails, since) {
  return providers[mb.provider].inbound(cfg(), account(mb), emails, since);
}

export function saveMailbox(userId, provider, email, secret) {
  const enc = seal(secret, cfg().secret);
  const existing = get('SELECT id FROM mailboxes WHERE user_id=? AND email=?', userId, email);
  if (existing) {
    run("UPDATE mailboxes SET secret_enc=?, provider=?, status='active', last_error=NULL WHERE id=?", enc, provider, existing.id);
    return existing.id;
  }
  return Number(run('INSERT INTO mailboxes(user_id,provider,email,secret_enc,created_at) VALUES(?,?,?,?,?)', userId, provider, email, enc, Date.now()).lastInsertRowid);
}
