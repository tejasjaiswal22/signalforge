// Vercel serves public/ directly; this adapter only handles the app's dynamic routes.
const HANDLER_PATH = '/api/signalforge';
const REWRITE_KEY = '__signalforge_path';
const APP_PATH = /^\/(?:(?:api|auth)\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*|mcp|healthz)$/;
const PUBLIC_CONFIG = new Set(['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'APP_SECRET', 'SETUP_TOKEN']);
let app;
const loadApp = () => app ??= import('../src/server.js');

export function requestTarget(incoming) {
  if (typeof incoming !== 'string' || !incoming.startsWith('/') || incoming.startsWith('//')) return null;
  const url = new URL(incoming, 'http://signalforge.invalid');
  let path = url.pathname.replace(/\/$/, '');
  if (path === HANDLER_PATH) {
    const paths = url.searchParams.getAll(REWRITE_KEY);
    if (paths.length !== 1) return null;
    path = paths[0];
  }
  if (path === HANDLER_PATH || !APP_PATH.test(path)) return null;
  // Use the native path when Vercel preserves it. On invocations where Vercel
  // exposes the rewritten URL, use the explicit route parameter instead.
  if (url.searchParams.has(REWRITE_KEY)) url.searchParams.delete(REWRITE_KEY);
  return path + url.search;
}

function jsonError(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

export function createVercelHandler(load = loadApp) {
  return async function handler(req, res) {
    let target;
    try { target = requestTarget(req.url); }
    catch { return jsonError(res, 400, { error: 'Invalid request URL' }); }
    if (!target) return jsonError(res, 404, { error: 'Not found' });

    let application;
    try {
      application = await load();
      await application.initializeApp({ vercel: true });
    } catch (error) {
      if (error?.code === 'SF_CONFIG_MISSING') {
        const missing = Array.isArray(error.missing) ? [...new Set(error.missing.filter((key) => PUBLIC_CONFIG.has(key)))] : [];
        return jsonError(res, 503, {
          code: 'SF_CONFIG_MISSING',
          error: 'SignalForge is not configured. Check the required Vercel environment variables.',
          ...(missing.length ? { missing } : {}),
        });
      }
      console.error('[signalforge] Initialization failed');
      return jsonError(res, 503, { error: 'SignalForge could not start. Check the deployment logs.' });
    }

    // Do not read the body or change headers here. The Node handler owns
    // streaming, cookies, OAuth redirects, method checks and authorization.
    req.url = target;
    try { return await application.handleRequest(req, res); }
    catch {
      console.error('[signalforge] Request handler failed');
      if (!res.headersSent) return jsonError(res, 500, { error: 'SignalForge could not process the request.' });
      if (!res.writableEnded) res.end();
    }
  };
}

export default createVercelHandler();
