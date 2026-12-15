import net from 'node:net';
import tls from 'node:tls';
import { buildMime, newMessageId, addrOf } from './util.js';

// Tiny socket helper: waits for data matching a predicate.
class Conn {
  constructor(sock) {
    this.sock = sock; this.buf = ''; this.waiters = [];
    sock.setEncoding('utf8');
    sock.on('data', (d) => { this.buf += d; this.flush(); });
    sock.on('error', (e) => this.fail(e));
    sock.on('close', () => this.fail(new Error('connection closed')));
    sock.setTimeout(20000, () => this.fail(new Error('timeout')));
  }
  fail(e) { const w = this.waiters; this.waiters = []; w.forEach((x) => x.reject(e)); this.dead = e; }
  flush() {
    this.waiters = this.waiters.filter((w) => {
      const r = w.test(this.buf);
      if (r == null) return true;
      this.buf = this.buf.slice(r); w.resolve(w.text(this.buf, r)); return false;
    });
  }
  until(test) { // test(buf) -> end index or null; resolves consumed text
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      let consumed = '';
      const w = { reject, resolve, test: (b) => { const r = test(b); if (r != null) consumed = b.slice(0, r); return r; }, text: () => consumed };
      this.waiters.push(w); this.flush();
    });
  }
  write(s) { this.sock.write(s); }
  end() { try { this.sock.end(); } catch { /* ignore */ } }
}

const connect = (host, port, secure) => new Promise((resolve, reject) => {
  const s = secure ? tls.connect({ host, port, servername: host }, () => resolve(s)) : net.connect({ host, port }, () => resolve(s));
  s.once('error', reject);
});

// ---------------- SMTP ----------------
async function smtpReply(c) {
  const txt = await c.until((b) => { const m = b.match(/(?:^|\r\n)(\d{3}) [^\r\n]*\r\n/); return m ? m.index + m[0].length : null; });
  const code = Number(txt.trim().split(/\r\n/).pop().slice(0, 3));
  return { code, txt };
}
async function cmd(c, line, ok) {
  c.write(`${line}\r\n`);
  const r = await smtpReply(c);
  if (!ok.includes(r.code)) throw new Error(`SMTP ${line.split(' ')[0]} failed: ${r.txt.trim().slice(0, 160)}`);
  return r;
}

export async function smtpSend(s, { from, to, raw }) {
  const sock = await connect(s.host, s.port, !!s.secure);
  let c = new Conn(sock);
  try {
    let r = await smtpReply(c);
    if (r.code !== 220) throw new Error(`SMTP greeting: ${r.txt.trim()}`);
    let ehlo = await cmd(c, 'EHLO signalforge.local', [250]);
    if (!s.secure && /STARTTLS/i.test(ehlo.txt) && s.starttls !== false) {
      await cmd(c, 'STARTTLS', [220]);
      sock.removeAllListeners('data');
      const up = tls.connect({ socket: sock, servername: s.host, rejectUnauthorized: s.rejectUnauthorized !== false });
      await new Promise((res, rej) => { up.once('secureConnect', res); up.once('error', rej); });
      c = new Conn(up);
      ehlo = await cmd(c, 'EHLO signalforge.local', [250]);
    }
    if (s.user) {
      const plain = Buffer.from(`\0${s.user}\0${s.pass}`).toString('base64');
      await cmd(c, `AUTH PLAIN ${plain}`, [235]);
    }
    await cmd(c, `MAIL FROM:<${from}>`, [250]);
    await cmd(c, `RCPT TO:<${to}>`, [250, 251]);
    await cmd(c, 'DATA', [354]);
    c.write(`${raw.replace(/^\./gm, '..')}\r\n.\r\n`);
    const done = await smtpReply(c);
    if (done.code !== 250) throw new Error(`SMTP rejected message: ${done.txt.trim().slice(0, 160)}`);
    try { c.write('QUIT\r\n'); } catch { /* ignore */ }
  } finally { c.end(); }
}

export async function send(_c, acct, m) {
  const s = acct.secret.smtp;
  const messageId = newMessageId(acct.email);
  const refs = m.thread?.references ? `${m.thread.references} ${m.thread.rfcId}`.trim() : m.thread?.rfcId;
  const raw = buildMime({ from: acct.email, fromName: m.fromName, to: m.to, subject: m.subject, text: m.text, messageId,
    inReplyTo: m.thread?.rfcId, references: refs, listUnsubscribe: acct.email });
  await smtpSend(s, { from: acct.email, to: m.to, raw });
  return { providerId: messageId, threadId: m.thread?.threadId || messageId, rfcId: messageId };
}

// ---------------- IMAP ----------------
const q = (s) => `"${String(s).replace(/(["\\])/g, '\\$1')}"`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const imapDate = (ms) => { const d = new Date(ms); return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`; };

async function imapCmd(c, tag, line) {
  c.write(`${tag} ${line}\r\n`);
  const re = new RegExp(`(?:^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`);
  const txt = await c.until((b) => { const m = b.match(re); return m ? m.index + m[0].length : null; });
  const st = txt.match(re)[1];
  if (st !== 'OK') throw new Error(`IMAP ${line.split(' ')[0]} ${st}: ${txt.trim().split('\r\n').pop().slice(0, 160)}`);
  return txt;
}

function parseHeaders(block) {
  const out = {};
  for (const line of block.replace(/\r\n[ \t]+/g, ' ').split(/\r\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

export async function imapFetchSince(i, since, max = 300) {
  const sock = await connect(i.host, i.port, i.secure !== false);
  const c = new Conn(sock);
  try {
    await c.until((b) => (b.includes('\r\n') ? b.indexOf('\r\n') + 2 : null));
    await imapCmd(c, 'a1', `LOGIN ${q(i.user)} ${q(i.pass)}`);
    await imapCmd(c, 'a2', 'SELECT INBOX');
    const s = await imapCmd(c, 'a3', `SEARCH SINCE ${imapDate(since)}`);
    const ids = (s.match(/\* SEARCH([\d ]*)/)?.[1] || '').trim().split(/\s+/).filter(Boolean).slice(-max);
    if (!ids.length) return [];
    const f = await imapCmd(c, 'a4', `FETCH ${ids.join(',')} (INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT MESSAGE-ID IN-REPLY-TO)])`);
    const out = [];
    const re = /\* (\d+) FETCH \([^\r\n]*?\{(\d+)\}\r\n/g;
    let m;
    while ((m = re.exec(f))) {
      const len = Number(m[2]);
      const start = m.index + m[0].length;
      const hdrs = parseHeaders(f.slice(start, start + len));
      const tail = f.slice(start + len, start + len + 200);
      const idate = (m[0] + tail).match(/INTERNALDATE "([^"]+)"/)?.[1];
      out.push({ from: addrOf(hdrs.from), subject: hdrs.subject || '', rfcId: hdrs['message-id'] || '', inReplyTo: hdrs['in-reply-to'] || '', at: idate ? Date.parse(idate) || Date.now() : Date.now() });
      re.lastIndex = start + len;
    }
    return out;
  } finally { try { c.write('a9 LOGOUT\r\n'); } catch { /* ignore */ } c.end(); }
}

export async function inbound(_c, acct, emails, since) {
  const want = new Set(emails.map((e) => e.toLowerCase()));
  const msgs = await imapFetchSince(acct.secret.imap, since);
  const replies = msgs.filter((m) => want.has(m.from)).map((m) => ({ id: m.rfcId || `${m.from}-${m.at}`, threadId: m.inReplyTo || null, from: m.from, subject: m.subject, snippet: '', at: m.at }));
  // Bounce bodies are not fetched over IMAP (headers only), so bounces are not auto-detected for SMTP/IMAP mailboxes.
  return { replies, bounces: [] };
}

export async function verify(secret) {
  const results = {};
  const s = secret.smtp;
  const sock = await connect(s.host, s.port, !!s.secure);
  const c = new Conn(sock);
  try {
    const g = await smtpReply(c);
    if (g.code !== 220) throw new Error(`SMTP greeting ${g.txt.trim()}`);
    results.smtp = 'reachable';
  } finally { c.end(); }
  const rows = await imapFetchSince(secret.imap, Date.now(), 1);
  results.imap = `login ok (${rows.length} today)`;
  return results;
}
