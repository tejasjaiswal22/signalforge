import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startApiMock } from './mocks.js';

// Boots the real app against mock providers in an isolated temp data dir.
export async function boot(extraEnv = {}) {
  const mock = await startApiMock();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-'));
  Object.assign(process.env, mock.env, { DATA_DIR: dir, APP_SECRET: 'test-secret-test-secret', ...extraEnv });
  const { openDb } = await import('../src/db.js');
  const { createApp, bootstrapData } = await import('../src/server.js');
  openDb(':memory:'); bootstrapData();
  const app = createApp();
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  process.env.BASE_URL = base;
  let cookie = '';
  async function api(method, p, body, { raw = false, headers = {} } = {}) {
    const res = await fetch(base + p, { method, redirect: 'manual', headers: { 'content-type': 'application/json', 'x-sf': '1', cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    if (raw) return res;
    const t = await res.text(); let d; try { d = t ? JSON.parse(t) : null; } catch { d = t; }
    if (!res.ok) throw Object.assign(new Error(`${res.status} ${d?.error || t}`), { status: res.status, data: d });
    return d;
  }
  return { api, mock, base, close: () => { app.close(); mock.close(); }, clearCookie: () => { cookie = ''; } };
}
