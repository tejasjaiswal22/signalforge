import {test} from 'node:test';
import assert from 'node:assert/strict';
import {remoteDatabaseConfig,cfg} from '../src/config.js';
import {boot} from './harness.js';

test('hosted boot requires durable SQLite and a stable secret; never defaults to a file URL', () => {
  assert.throws(() => remoteDatabaseConfig({ TURSO_DATABASE_URL:'file:/tmp/db',APP_SECRET:'change-me' }), err =>
    err.code==='SF_CONFIG_MISSING' && err.missing.join(',')==='TURSO_DATABASE_URL,TURSO_AUTH_TOKEN,APP_SECRET');
  assert.deepEqual(remoteDatabaseConfig({
    TURSO_DATABASE_URL:'libsql://database.example.test', TURSO_AUTH_TOKEN:'unit-test-token', APP_SECRET:'a'.repeat(32),
  }), {url:'libsql://database.example.test',authToken:'unit-test-token'});
  const before={...process.env};
  try {
    delete process.env.BASE_URL;
    Object.assign(process.env,{VERCEL:'1',VERCEL_ENV:'preview',VERCEL_URL:'preview.example.test',VERCEL_PROJECT_PRODUCTION_URL:'production.example.test'});
    assert.equal(cfg().baseUrl,'https://preview.example.test');
    process.env.VERCEL_ENV='production';
    assert.equal(cfg().baseUrl,'https://production.example.test');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env,before);
  }
});

test('first admin setup can be locked; Vercel cron requires its own secret', async (t) => {
  const setupToken = 'unit-test-first-admin-token';
  const cronSecret = 'unit-test-cron-token';
  const h=await boot({SETUP_TOKEN:setupToken,CRON_SECRET:cronSecret}); t.after(h.close);
  const {api}=h;
  assert.deepEqual(await api('GET','/api/bootstrap'),{needsSetup:true,setupTokenRequired:true});
  const admin={email:'agent@unit.test',password:'fake-test-password'};
  await assert.rejects(api('POST','/api/auth/register',admin),/403 Invalid setup token/);
  assert.equal((await api('POST','/api/auth/register',{...admin,setupToken})).user.role,'admin');
  assert.deepEqual(await api('GET','/api/bootstrap'),{needsSetup:false,setupTokenRequired:false});
  await assert.rejects(api('GET','/api/cron'),/401/);
  const headers={authorization:`Bearer ${cronSecret}`};
  assert.deepEqual(await api('GET','/api/cron',undefined,{headers}),{ok:true,synced:0,sent:0,errorCount:0});
});
