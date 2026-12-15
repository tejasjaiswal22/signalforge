import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createVercelHandler, requestTarget } from '../api/signalforge.js';

test('Vercel keeps assets static and rewrites all dynamic namespaces', () => {
  const config = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.equal(config.outputDirectory, 'public');
  for (const path of ['index.html', 'app.js', 'style.css'])
    assert.ok(existsSync(new URL('../public/' + path, import.meta.url)));
  assert.deepEqual(config.routes[0], { handle:'filesystem' });
  const rewrite = config.routes[1];
  assert.deepEqual(config.routes[2], { src: '^/$', dest: '/index.html' });
  const match = new RegExp(rewrite.src);
  for (const path of ['/api/me', '/api/leads/21', '/api/cron', '/auth/google/callback', '/mcp', '/healthz']) {
    const params = new URL(path.replace(match, rewrite.dest), 'https://example.test');
    assert.equal(params.pathname, '/api/signalforge', path);
    assert.equal(params.searchParams.get('__signalforge_path'), path);
  }
  for (const path of ['/', '/style.css', '/app.js'])
    assert.equal(match.test(path), false, path);
  assert.equal(config.crons, undefined, 'No automatic sending schedule in default configuration');
});

test('preserves original or rewritten path and repeated query values', () => {
  assert.equal(requestTarget('/api/leads/21?name=A%20B'), '/api/leads/21?name=A%20B');
  const path = requestTarget('/api/signalforge?__signalforge_path=/auth/google/callback&code=a%2Bb&state=abc&scope=a&scope=b');
  const url = new URL(path, 'https://example.test');
  assert.equal(url.pathname, '/auth/google/callback');
  assert.equal(url.searchParams.get('code'), 'a+b');
  assert.equal(url.searchParams.get('state'), 'abc');
  assert.deepEqual(url.searchParams.getAll('scope'), ['a', 'b']);
  assert.equal(url.searchParams.has('__signalforge_path'), false);
  assert.equal(requestTarget('/api/leads?__signalforge_path=/api/cron&name=A'), '/api/leads?name=A');
  assert.equal(requestTarget('/healthz/'), '/healthz');
  for (const path of ['/api/signalforge','/api/signalforge?__signalforge_path=/app.js','/api/signalforge?__signalforge_path=/api/missing&__signalforge_path=/api/cron'])
    assert.equal(requestTarget(path), null);
});

async function withServer(handler, run) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await run('http://127.0.0.1:' + server.address().port); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

test('adapter leaves method, body and headers intact for the Node handler', async () => {
  let starts = 0;
  const wrapper = createVercelHandler(async () => ({
    initializeApp: (options) => { assert.deepEqual(options, { vercel: true }); starts++; },
    handleRequest: async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        method: req.method, url: req.url, body: Buffer.concat(chunks).toString(), marker: req.headers['x-sf'],
      }));
    },
  }));
  await withServer(wrapper, async (base) => {
    assert.equal((await fetch(base + '/style.css')).status, 404);
    assert.equal(starts, 0, 'The adapter does not initialize the app for a static URL');
    const response = await fetch(base + '/api/signalforge?__signalforge_path=/api/leads/21&mode=edit', {
      method: 'PATCH', headers: { 'content-type': 'application/json', 'x-sf': '1' }, body: '{"name":"Acme"}',
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      method: 'PATCH', url: '/api/leads/21?mode=edit', body: '{"name":"Acme"}', marker: '1',
    });
    assert.equal(starts, 1);
  });
});

test('missing Vercel configuration gets a redacted 503 and no fallback', async () => {
  let served = false;
  const wrapper = createVercelHandler(async () => ({
    initializeApp: () => {
      throw Object.assign(new Error('contains non-public config value'), {
        code: 'SF_CONFIG_MISSING', missing: ['TURSO_DATABASE_URL', 'non-public config value'],
      });
    },
    handleRequest: () => { served = true; },
  }));
  await withServer(wrapper, async (base) => {
    const response = await fetch(base + '/api/signalforge?__signalforge_path=/healthz');
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.equal(body.code, 'SF_CONFIG_MISSING');
    assert.deepEqual(body.missing, ['TURSO_DATABASE_URL']);
    assert.doesNotMatch(JSON.stringify(body), /non-public/);
    assert.equal(served, false);
  });
});
