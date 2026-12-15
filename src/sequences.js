import { all, get, run, now, tx, getSetting, logActivity } from './db.js';
import { sendVia, inboundVia } from './mail/index.js';
import { emailKey } from './mail/util.js';
import { isSuppressed, suppress, validEmail } from './leads.js';
import { fail } from './errors.js';

const DAY = 86400000;
const STOP_STAGES = new Set(['replied', 'meeting', 'won', 'lost', 'unsubscribed']);
export const wordCount = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

// {{var}} or {{var|fallback}}. Variables with no value and no fallback are reported as missing and block sending.
export function render(tpl, ctx) {
  const missing = new Set();
  const text = String(tpl || '').replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/gi, (_, k, fb) => {
    const v = ctx[k.toLowerCase()];
    if (v != null && String(v).trim() !== '') return String(v).trim();
    if (fb != null) return fb.trim();
    missing.add(k); return '';
  });
  return { text, missing: [...missing] };
}

export function leadContext(lead, senderName) {
  const sig = get('SELECT text FROM signals WHERE lead_id=? ORDER BY detected_at DESC LIMIT 1', lead.id);
  const [fn, ...rest] = (lead.contact_name || '').split(/\s+/);
  return { first_name: lead.first_name || fn || '', last_name: rest.join(' '), company: lead.company, title: lead.title,
    domain: lead.domain, signal: sig?.text.replace(/^Hiring:\s*/i, 'hiring for ') || '', sender_name: senderName || '' };
}

const steps = (seq) => JSON.parse(seq.steps);
const senderOf = (mb) => {
  const u = mb ? get('SELECT name FROM users WHERE id=?', mb.user_id) : null;
  return getSetting('sender').name || u?.name || '';
};

export function preview(enr) {
  const lead = get('SELECT * FROM leads WHERE id=?', enr.lead_id);
  const seq = get('SELECT * FROM sequences WHERE id=?', enr.sequence_id);
  const mb = enr.mailbox_id ? get('SELECT * FROM mailboxes WHERE id=?', enr.mailbox_id) : null;
  const step = steps(seq)[enr.step];
  if (!step) return null;
  const ctx = leadContext(lead, senderOf(mb));
  const body = render(step.body, ctx);
  const subj = enr.step > 0 && enr.root_subject ? { text: `Re: ${enr.root_subject.replace(/^Re:\s*/i, '')}`, missing: [] } : render(step.subject || '', ctx);
  const opt = getSetting('sending').optOutLine;
  const text = step.channel === 'email' && opt ? `${body.text}\n\n${opt}` : body.text;
  return { lead, seq, mb, step, channel: step.channel || 'email', subject: subj.text, text, missing: [...new Set([...body.missing, ...subj.missing])], words: wordCount(body.text) };
}

const startOfUtcDay = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
export const sentToday = (mbId) => get("SELECT count(*) n FROM messages WHERE mailbox_id=? AND direction='out' AND at>=?", mbId, startOfUtcDay()).n;

export function checkSend(p) {
  const s = getSetting('sending');
  if (p.channel !== 'email') return { ok: true };
  if (!p.mb) return { ok: false, reason: 'No mailbox chosen for this enrollment' };
  if (p.mb.status !== 'active') return { ok: false, reason: `Mailbox needs attention: ${p.mb.last_error || p.mb.status}` };
  const e = p.lead.email;
  if (!validEmail(e)) return { ok: false, reason: 'Lead has no valid email' };
  if (isSuppressed(e)) return { ok: false, reason: 'Email is on the suppression list' };
  if (STOP_STAGES.has(p.lead.stage)) return { ok: false, reason: `Lead is ${p.lead.stage}` };
  if (p.lead.email_status === 'invalid') return { ok: false, reason: 'Email marked invalid' };
  if (p.lead.email_status !== 'verified' && !s.allowUnverified) return { ok: false, reason: `Email is ${p.lead.email_status}, verified only (change in Settings)` };
  if (p.missing.length) return { ok: false, reason: `Missing: ${p.missing.join(', ')}` };
  if (!p.subject.trim() || !p.text.trim()) return { ok: false, reason: 'Empty subject or body' };
  if (sentToday(p.mb.id) >= p.mb.daily_limit) return { ok: false, reason: `Daily limit reached (${p.mb.daily_limit})` };
  return { ok: true };
}

export function requireMailboxAccess(user, id) {
  if (id == null || id === '') return null;
  const mailbox = get('SELECT id, user_id FROM mailboxes WHERE id=?', Number(id));
  if (!mailbox || (user.role !== 'admin' && mailbox.user_id !== user.id)) throw fail(403, 'That mailbox is not yours');
  return mailbox;
}

export function requireEnrollmentAccess(user, id) {
  const e = get(`SELECT e.*, l.owner_id lead_owner, m.user_id mailbox_owner
    FROM enrollments e JOIN leads l ON l.id=e.lead_id LEFT JOIN mailboxes m ON m.id=e.mailbox_id WHERE e.id=?`, Number(id));
  if (!e || (user.role !== 'admin' && (
    (e.lead_owner != null && e.lead_owner !== user.id) ||
    (e.mailbox_id != null ? e.mailbox_owner !== user.id : e.lead_owner !== user.id)
  ))) throw fail(404, 'Not found');
  return e;
}

export function enroll(leadId, sequenceId, mailboxId, userId) {
  const lead = get('SELECT * FROM leads WHERE id=?', leadId);
  const seq = get('SELECT * FROM sequences WHERE id=?', sequenceId);
  if (!lead || !seq) throw fail(404, 'Lead or sequence not found');
  const first = steps(seq)[0];
  if ((first.channel || 'email') === 'email' && !mailboxId) throw fail(400, 'Pick a mailbox to send from');
  const ex = get('SELECT * FROM enrollments WHERE lead_id=? AND sequence_id=?', leadId, sequenceId);
  if (ex) return { id: ex.id, existing: true };
  const r = run('INSERT INTO enrollments(lead_id,sequence_id,mailbox_id,next_at,created_at) VALUES(?,?,?,?,?)', leadId, sequenceId, mailboxId || null, now(), now());
  if (lead.stage === 'new') run("UPDATE leads SET stage='sequenced', updated_at=? WHERE id=?", now(), leadId);
  logActivity(leadId, userId, 'enroll', `Enrolled in ${seq.name}`);
  return { id: Number(r.lastInsertRowid), existing: false };
}

function advance(enr, seq) {
  const st = steps(seq);
  const next = st[enr.step + 1];
  if (!next) return run("UPDATE enrollments SET step=step+1, status='completed' WHERE id=? AND step=? AND status='active'", enr.id, enr.step);
  const delay = Math.max(0, (next.day ?? 0) - (st[enr.step].day ?? 0));
  run("UPDATE enrollments SET step=step+1, next_at=? WHERE id=? AND step=? AND status='active'", now() + delay * DAY, enr.id, enr.step);
}

const attemptBlocker = (enr) => {
  const a = get('SELECT state FROM send_attempts WHERE enrollment_id=? AND step=?', enr.id, enr.step);
  if (!a) return null;
  return a.state === 'sending'
    ? 'This step is already claimed. If it stays blocked, check Sent mail before stopping the enrollment.'
    : 'This step was already attempted. Check Sent mail before stopping the enrollment; automatic retry is blocked.';
};

export async function sendStep(enrId, userId, expectedStep) {
  const enr = get('SELECT * FROM enrollments WHERE id=?', enrId);
  if (!enr || enr.status !== 'active') throw fail(400, 'Enrollment is not active');
  if (expectedStep != null && Number(expectedStep) !== enr.step + 1) throw fail(409, 'The queue changed. Refresh before sending.');
  if (enr.next_at > now()) throw fail(409, 'This step is not due yet');
  const p = preview(enr);
  if (!p) throw fail(400, 'No such step');
  const chk = checkSend(p);
  if (!chk.ok) throw fail(400, chk.reason);
  if (p.channel !== 'email') { // manual task (LinkedIn, call): the human did it, we advance
    tx(() => {
      advance(enr, p.seq);
      logActivity(p.lead.id, userId, p.channel, `Done: ${p.step.note || p.channel}`);
    });
    return { done: true, channel: p.channel };
  }
  let thread = null;
  if (enr.thread_id) {
    const last = get("SELECT * FROM messages WHERE enrollment_id=? AND direction='out' ORDER BY at DESC LIMIT 1", enr.id);
    thread = { threadId: enr.thread_id, providerId: enr.last_provider_id, rfcId: last?.rfc_id || null };
  }
  // Persist the claim before provider I/O. On ambiguous failures or a crash, do not retry automatically.
  const claim = run(`INSERT OR IGNORE INTO send_attempts(enrollment_id,step,state,claimed_at)
    SELECT id,step,'sending',? FROM enrollments WHERE id=? AND step=? AND status='active' AND next_at<=?`, now(), enr.id, enr.step, now());
  if (!Number(claim.changes)) throw fail(409, attemptBlocker(enr) || 'This step changed. Refresh the queue.');
  let res;
  try {
    res = await sendVia(p.mb, { to: p.lead.email, subject: p.subject, text: p.text, fromName: senderOf(p.mb), thread });
  } catch (e) {
    run("UPDATE send_attempts SET state='uncertain' WHERE enrollment_id=? AND step=?", enr.id, enr.step);
    if (/\b(401|403)\b|invalid_grant|AUTH|authentication/i.test(e.message))
      run("UPDATE mailboxes SET status='error', last_error=? WHERE id=?", `Reconnect needed: ${e.message.slice(0, 120)}`, p.mb.id);
    throw e;
  }
  tx(() => {
    run('INSERT OR IGNORE INTO messages(lead_id,enrollment_id,mailbox_id,direction,provider_id,thread_id,rfc_id,subject,snippet,at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      p.lead.id, enr.id, p.mb.id, 'out', res.providerId, res.threadId, res.rfcId, p.subject, p.text.slice(0, 200), now());
    run('UPDATE enrollments SET thread_id=?, last_provider_id=?, root_subject=COALESCE(root_subject, ?) WHERE id=?', res.threadId, res.providerId, p.subject, enr.id);
    run("UPDATE leads SET stage='contacted', updated_at=? WHERE id=? AND stage IN ('new','sequenced')", now(), p.lead.id);
    run("UPDATE send_attempts SET state='sent' WHERE enrollment_id=? AND step=?", enr.id, enr.step);
    advance(enr, p.seq);
    logActivity(p.lead.id, userId, 'email', `Sent step ${enr.step + 1}: ${p.subject}`);
  });
  return { sent: true, to: p.lead.email, subject: p.subject };
}

export function skipStep(enrId, userId) {
  const enr = get('SELECT * FROM enrollments WHERE id=?', enrId);
  if (!enr || enr.status !== 'active') throw fail(400, 'Enrollment is not active');
  const blocker = attemptBlocker(enr);
  if (blocker) throw fail(409, blocker);
  advance(enr, get('SELECT * FROM sequences WHERE id=?', enr.sequence_id));
  logActivity(enr.lead_id, userId, 'skip', `Skipped step ${enr.step + 1}`);
}

export function stopEnrollment(enrId, status = 'stopped') {
  run("UPDATE enrollments SET status=? WHERE id=? AND status='active'", status, enrId);
}

export function dueQueue(user) {
  const rows = all(`SELECT e.* FROM enrollments e JOIN leads l ON l.id=e.lead_id LEFT JOIN mailboxes m ON m.id=e.mailbox_id
    WHERE e.status='active' AND e.next_at<=? ${user.role === 'admin' ? '' : 'AND (l.owner_id IS NULL OR l.owner_id=?) AND (m.user_id=? OR (e.mailbox_id IS NULL AND l.owner_id=?))'} ORDER BY e.next_at LIMIT 200`,
  ...(user.role === 'admin' ? [now()] : [now(), user.id, user.id, user.id]));
  return rows.map((e) => {
    const p = preview(e);
    if (!p) return null;
    const blocker = attemptBlocker(e);
    const chk = blocker ? { ok: false, reason: blocker } : checkSend(p);
    return { enrollmentId: e.id, step: e.step + 1, of: steps(p.seq).length, channel: p.channel, lead: { id: p.lead.id, company: p.lead.company, name: p.lead.contact_name, email: p.lead.email, score: p.lead.score, email_status: p.lead.email_status },
      sequence: p.seq.name, mailbox: p.mb?.email || null, subject: p.subject, text: p.text, note: p.step.note || '', words: p.words, ready: chk.ok, blocker: chk.ok ? null : chk.reason };
  }).filter(Boolean);
}

// ---------- inbox sync: replies, unsubscribes, bounces ----------
const UNSUB = /\b(unsubscribe|remove me|stop (emailing|sending|contacting)|do not (contact|email)|don'?t (contact|email)|opt[- ]?out)\b|^\s*stop\b/i;

export async function syncMailbox(mb) {
  const leads = all(`SELECT DISTINCT l.* FROM leads l JOIN enrollments e ON e.lead_id=l.id WHERE e.mailbox_id=? AND l.email IS NOT NULL
    AND e.created_at>=?`, mb.id, now() - 90 * DAY);
  const out = { replies: 0, unsubscribed: 0, bounced: 0 };
  if (!leads.length) { run('UPDATE mailboxes SET last_sync=?, last_error=NULL WHERE id=?', now(), mb.id); return out; }
  const byKey = new Map(leads.map((l) => [emailKey(l.email), l]));
  const since = mb.last_sync ? mb.last_sync - 2 * 3600000 : now() - 30 * DAY;
  let res;
  try { res = await inboundVia(mb, leads.map((l) => l.email), since); }
  catch (e) {
    const auth = /\b(401|403)\b|invalid_grant|AUTH|LOGIN/i.test(e.message);
    run('UPDATE mailboxes SET last_error=?, status=? WHERE id=?', e.message.slice(0, 200), auth ? 'error' : mb.status, mb.id);
    throw e;
  }
  for (const r of res.replies) {
    const lead = byKey.get(emailKey(r.from));
    if (!lead) continue;
    const firstOut = get("SELECT min(at) t FROM messages WHERE lead_id=? AND mailbox_id=? AND direction='out'", lead.id, mb.id)?.t;
    if (!firstOut || r.at < firstOut - 60000) continue; // older than our first email, not a reply to it
    const ins = run('INSERT OR IGNORE INTO messages(lead_id,mailbox_id,direction,provider_id,thread_id,subject,snippet,at) VALUES(?,?,?,?,?,?,?,?)',
      lead.id, mb.id, 'in', r.id, r.threadId || null, r.subject, (r.snippet || '').slice(0, 300), r.at);
    if (!Number(ins.changes)) continue;
    out.replies++;
    run("UPDATE enrollments SET status='replied' WHERE lead_id=? AND status='active'", lead.id);
    if (UNSUB.test(`${r.subject} ${r.snippet}`)) {
      suppress(lead.email, 'unsubscribe request'); run("UPDATE leads SET stage='unsubscribed', updated_at=? WHERE id=?", now(), lead.id);
      logActivity(lead.id, null, 'unsubscribe', 'Asked to stop. Added to suppression list.'); out.unsubscribed++;
    } else {
      if (['new', 'sequenced', 'contacted'].includes(lead.stage)) run("UPDATE leads SET stage='replied', updated_at=? WHERE id=?", now(), lead.id);
      logActivity(lead.id, null, 'reply', `Reply: ${(r.snippet || r.subject).slice(0, 140)}`);
    }
  }
  for (const b of res.bounces) {
    const lead = byKey.get(emailKey(b));
    if (!lead || lead.email_status === 'invalid') continue;
    run("UPDATE leads SET email_status='invalid', updated_at=? WHERE id=?", now(), lead.id);
    suppress(lead.email, 'bounced');
    run("UPDATE enrollments SET status='bounced' WHERE lead_id=? AND status='active'", lead.id);
    logActivity(lead.id, null, 'bounce', 'Email bounced. Marked invalid.'); out.bounced++;
  }
  run('UPDATE mailboxes SET last_sync=?, last_error=NULL WHERE id=?', now(), mb.id);
  return out;
}

export function inWindow(s, at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: s.tz, weekday: 'short', hour: 'numeric', hour12: false }).formatToParts(at);
  const wd = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[parts.find((p) => p.type === 'weekday').value];
  const hr = Number(parts.find((p) => p.type === 'hour').value) % 24;
  return s.days.includes(wd) && hr >= s.startHour && hr < s.endHour;
}

// One scheduler pass. Safe to call repeatedly; sends at most one email per mailbox per pass.
export async function tick() {
  const s = getSetting('sending');
  const out = { synced: 0, sent: 0, errors: [] };
  for (const mb of all("SELECT * FROM mailboxes WHERE status='active'")) {
    if (!mb.last_sync || now() - mb.last_sync >= 5 * 60000) {
      try { await syncMailbox(mb); out.synced++; } catch (e) { out.errors.push(`sync ${mb.email}: ${e.message}`); }
    }
  }
  if (!s.autoSend || !inWindow(s)) return out;
  for (const mb of all("SELECT * FROM mailboxes WHERE status='active'")) {
    const lastOut = get("SELECT max(at) t FROM messages WHERE mailbox_id=? AND direction='out'", mb.id)?.t || 0;
    if (now() - lastOut < s.minGapSec * 1000) continue;
    const due = all("SELECT * FROM enrollments WHERE status='active' AND mailbox_id=? AND next_at<=? ORDER BY next_at", mb.id, now());
    for (const e of due) {
      const p = preview(e);
      if (!p || p.channel !== 'email' || !checkSend(p).ok || attemptBlocker(e)) continue;
      try { await sendStep(e.id, null, e.step + 1); out.sent++; } catch (err) { out.errors.push(`send ${p.lead.email}: ${err.message}`); }
      break;
    }
  }
  return out;
}

export const DEFAULT_SEQUENCE = [
  { day: 0, channel: 'email', subject: 'Quick question, {{first_name|there}}',
    body: 'Hi {{first_name|there}},\n\nSaw this about {{company}}: {{signal}}\n\nWe test voice and chat agents before they reach real customers, so broken flows get caught in a test run, not on a live call. Happy to run one of your agents through it and send you the scorecard, no cost.\n\nWorth a look?\n\n{{sender_name}}' },
  { day: 3, channel: 'linkedin', note: 'Send a connection request. No pitch in the note.', body: 'Connect with {{first_name|them}} on LinkedIn and engage with one recent post.' },
  { day: 6, channel: 'email', body: 'Hi {{first_name|there}},\n\nBumping this once. If a scorecard on one of your agents is useful, reply with a number to call and I will run the test this week.\n\n{{sender_name}}' },
  { day: 10, channel: 'email', body: 'Hi {{first_name|there}},\n\nLast note from me. If voice agent quality becomes a priority at {{company}}, I am happy to share what we find in a test run. Otherwise, no worries.\n\n{{sender_name}}' },
];
