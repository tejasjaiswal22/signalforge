import http from 'node:http';
import net from 'node:net';

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const readAll = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const json = (res, code, d) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(d === undefined ? '' : JSON.stringify(d)); };
const decodeRaw = (raw) => {
  const txt = Buffer.from(raw, 'base64url').toString();
  const [head, body] = txt.split('\r\n\r\n');
  const h = Object.fromEntries(head.split('\r\n').map((l) => { const i = l.indexOf(':'); return [l.slice(0, i).toLowerCase(), l.slice(i + 1).trim()]; }));
  return { headers: h, body: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString() };
};

// One server standing in for Google OAuth, Gmail API, Microsoft login and Graph.
export async function startApiMock() {
  const state = { sent: [], inbox: [], bounces: [], tokenCalls: [], drafts: {}, n: 0, expireFirstToken: false };
  const srv = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x'); const p = u.pathname; const body = await readAll(req);
    // ---- Google ----
    if (p === '/g/token') {
      const f = new URLSearchParams(body); state.tokenCalls.push(f.get('grant_type'));
      if (f.get('grant_type') === 'refresh_token') return json(res, 200, { access_token: `g-access-${state.tokenCalls.length}`, expires_in: 3600 });
      return json(res, 200, { access_token: 'g-access-0', refresh_token: 'g-refresh', expires_in: state.expireFirstToken ? 1 : 3600 });
    }
    if (p === '/g/userinfo') return json(res, 200, { email: 'Me@Gmail.test', name: 'Me Sender' });
    if (!/^Bearer (g-|ms-)/.test(req.headers.authorization || '') && (p.startsWith('/gmail') || p.startsWith('/graph'))) return json(res, 401, { error: { message: 'bad token' } });
    if (p === '/gmail/messages/send' && req.method === 'POST') {
      const b = JSON.parse(body); const m = decodeRaw(b.raw); const id = `gm${++state.n}`;
      state.sent.push({ id, threadId: b.threadId || `th${state.n}`, ...m, provider: 'gmail' });
      return json(res, 200, { id, threadId: b.threadId || `th${state.n}` });
    }
    if (p === '/gmail/messages' && req.method === 'GET') {
      const q = u.searchParams.get('q') || '';
      if (/mailer-daemon/.test(q)) return json(res, 200, { messages: state.bounces.map((b) => ({ id: b.id })) });
      const froms = [...q.matchAll(/from:([^\s)]+)/g)].map((m) => m[1].toLowerCase());
      return json(res, 200, { messages: state.inbox.filter((m) => froms.includes(m.from)).map((m) => ({ id: m.id })) });
    }
    let m = p.match(/^\/gmail\/messages\/(.+)$/);
    if (m) {
      const s = state.sent.find((x) => x.id === m[1]);
      if (s) return json(res, 200, { id: s.id, threadId: s.threadId, payload: { headers: [{ name: 'Message-ID', value: s.headers['message-id'] }] } });
      const i = [...state.inbox, ...state.bounces].find((x) => x.id === m[1]);
      return json(res, 200, { id: i.id, threadId: i.threadId || 'tx', snippet: i.snippet, internalDate: String(i.at), payload: { headers: [{ name: 'From', value: i.fromHeader || i.from }, { name: 'Subject', value: i.subject }] } });
    }
    // ---- Microsoft ----
    if (p === '/ms/common/oauth2/v2.0/token') {
      const f = new URLSearchParams(body); state.tokenCalls.push(`ms-${f.get('grant_type')}`);
      return json(res, 200, { access_token: 'ms-access', refresh_token: 'ms-refresh', expires_in: 3600 });
    }
    if (p === '/graph/me') return json(res, 200, { mail: 'me@outlook.test', displayName: 'Me Outlook' });
    if (p === '/graph/me/messages' && req.method === 'POST') {
      const b = JSON.parse(body); const id = `d${++state.n}`;
      state.drafts[id] = { id, conversationId: `conv${state.n}`, subject: b.subject, text: b.body.content, to: b.toRecipients[0].emailAddress.address };
      return json(res, 201, { id, conversationId: `conv${state.n}`, internetMessageId: `<${id}@outlook.test>` });
    }
    m = p.match(/^\/graph\/me\/messages\/([^/]+)\/(send|createReply)$/);
    if (m && req.method === 'POST') {
      if (m[2] === 'send') { const d = state.drafts[m[1]]; state.sent.push({ ...d, provider: 'outlook' }); return json(res, 202); }
      const orig = state.drafts[m[1]]; const id = `d${++state.n}`;
      state.drafts[id] = { id, conversationId: orig.conversationId, subject: `RE: ${orig.subject}`, replyTo: m[1] };
      return json(res, 201, { id, conversationId: orig.conversationId });
    }
    m = p.match(/^\/graph\/me\/messages\/([^/]+)$/);
    if (m && req.method === 'PATCH') { const b = JSON.parse(body); Object.assign(state.drafts[m[1]], { text: b.body.content, to: b.toRecipients[0].emailAddress.address }); return json(res, 200, {}); }
    if (p === '/graph/me/mailFolders/inbox/messages') {
      return json(res, 200, { value: [...state.inbox, ...state.bounces].map((x) => ({ id: x.id, conversationId: x.threadId, from: { emailAddress: { address: x.from } }, subject: x.subject, bodyPreview: x.snippet, receivedDateTime: new Date(x.at).toISOString() })) });
    }
    json(res, 404, { error: { message: `mock: no route ${req.method} ${p}` } });
  });
  const port = await listen(srv);
  const base = `http://127.0.0.1:${port}`;
  return { state, base, close: () => srv.close(), env: {
    GOOGLE_CLIENT_ID: 'gid', GOOGLE_CLIENT_SECRET: 'gsecret', GOOGLE_AUTH_URL: `${base}/g/auth`, GOOGLE_TOKEN_URL: `${base}/g/token`, GMAIL_API: `${base}/gmail`, GOOGLE_USERINFO: `${base}/g/userinfo`,
    MS_CLIENT_ID: 'mid', MS_CLIENT_SECRET: 'msecret', MS_AUTH_BASE: `${base}/ms`, GRAPH_API: `${base}/graph` } };
}

// Minimal SMTP server that records messages.
export async function startSmtpMock({ pass = 'pw' } = {}) {
  const got = [];
  const srv = net.createServer((s) => {
    let buf = ''; let data = null; s.write('220 mock ESMTP\r\n');
    const cur = { from: null, to: null };
    s.on('data', (d) => {
      buf += d.toString();
      for (;;) {
        if (data !== null) { const i = buf.indexOf('\r\n.\r\n'); if (i < 0) return; got.push({ ...cur, raw: buf.slice(0, i) }); buf = buf.slice(i + 5); data = null; s.write('250 queued\r\n'); continue; }
        const i = buf.indexOf('\r\n'); if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^EHLO/i.test(line)) s.write('250-mock\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH PLAIN/i.test(line)) { const [, , p] = Buffer.from(line.split(' ')[2], 'base64').toString().split('\0'); s.write(p === pass ? '235 ok\r\n' : '535 bad credentials\r\n'); }
        else if (/^MAIL FROM/i.test(line)) { cur.from = line.match(/<(.*)>/)[1]; s.write('250 ok\r\n'); }
        else if (/^RCPT TO/i.test(line)) { cur.to = line.match(/<(.*)>/)[1]; s.write('250 ok\r\n'); }
        else if (/^DATA/i.test(line)) { data = ''; s.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { s.write('221 bye\r\n'); s.end(); }
        else s.write('500 ?\r\n');
      }
    });
  });
  const port = await listen(srv);
  return { got, port, close: () => srv.close() };
}

// Minimal IMAP server (plain TCP) serving a fixed inbox.
export async function startImapMock({ pass = 'pw' } = {}) {
  const inbox = []; // {from, subject, msgid, inReplyTo, date}
  const srv = net.createServer((s) => {
    s.write('* OK mock IMAP ready\r\n'); let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      let i; while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        const [tag, cmd, ...rest] = line.split(' ');
        if (cmd === 'LOGIN') s.write(rest[1] === `"${pass}"` ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] bad login\r\n`);
        else if (cmd === 'SELECT') s.write(`* ${inbox.length} EXISTS\r\n${tag} OK [READ-WRITE] done\r\n`);
        else if (cmd === 'SEARCH') s.write(`* SEARCH ${inbox.map((_, k) => k + 1).join(' ')}\r\n${tag} OK done\r\n`);
        else if (cmd === 'FETCH') {
          const ids = rest[0].split(',').map(Number); let out = '';
          for (const n of ids) { const m = inbox[n - 1]; const h = `From: ${m.from}\r\nSubject: ${m.subject}\r\nMessage-ID: ${m.msgid}\r\nIn-Reply-To: ${m.inReplyTo || ''}\r\n\r\n`; out += `* ${n} FETCH (INTERNALDATE "${m.date}" BODY[HEADER.FIELDS (FROM SUBJECT MESSAGE-ID IN-REPLY-TO)] {${Buffer.byteLength(h)}}\r\n${h})\r\n`; }
          s.write(`${out}${tag} OK done\r\n`);
        } else if (cmd === 'LOGOUT') { s.write(`* BYE\r\n${tag} OK bye\r\n`); s.end(); }
        else s.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  const port = await listen(srv);
  return { inbox, port, close: () => srv.close() };
}
