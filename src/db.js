import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { cfg, remoteDatabaseConfig } from './config.js';
import { CRM_SCHEMA, CRM_BACKFILL } from './crm-schema.js';

let db;
const scope = new AsyncLocalStorage();
const current = () => scope.getStore() ?? db;

// Private CRM handlers use request-local SQLite. Only server-owned, fixed tables
// are materialized. No user-supplied SQL, database filenames or DB images.
export async function withWorkspaceData(snapshot, members, action, write) {
  const scoped = new DatabaseSync(':memory:');
  const base = ['leads','signals','sequences','settings','activity','suppressions'];
  const crm = ['crm_accounts','crm_contacts','crm_lead_links','crm_deals','crm_deal_activity','crm_tasks'];
  const restore = (table) => {
    const rows = snapshot[table];
    if (!rows?.length) return;
    const columns = scoped.prepare('PRAGMA table_info('+table+')').all().map(c=>c.name);
    const stmt = scoped.prepare('INSERT INTO '+table+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
    for (const row of rows) stmt.run(...columns.map(k=>row[k] ?? null));
  };
  try {
    scoped.exec('PRAGMA foreign_keys=ON');
    scoped.exec(SCHEMA);
    const insert = scoped.prepare('INSERT INTO users(id,email,name,pass_hash,role,created_at) VALUES (?,?,?,?,?,?)');
    for(const m of members) insert.run(m.id,m.email,m.name,'',m.role,m.created_at);
    base.forEach(restore);
    // Install the lead-index triggers after restoring existing leads.
    scoped.exec(CRM_SCHEMA);
    // Only private workspaces have this table. Old snapshots start with no tasks.
    scoped.exec(`CREATE TABLE crm_tasks(
      id INTEGER PRIMARY KEY,title TEXT NOT NULL,owner_id INTEGER NOT NULL REFERENCES users(id),
      created_by INTEGER NOT NULL REFERENCES users(id),due TEXT NOT NULL,completed_at INTEGER,
      created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
      deal_id INTEGER REFERENCES crm_deals(id) ON DELETE CASCADE,
      CHECK(lead_id IS NULL OR deal_id IS NULL)
    )`);
    crm.forEach(restore);
    const result = await scope.run(scoped,action);
    const data = write ? Object.fromEntries([...base,...crm].map(name =>
      [name,scoped.prepare('SELECT * FROM '+name).all()])) : null;
    return {result,data};
  } finally { scoped.close(); }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_leases(name TEXT PRIMARY KEY,owner TEXT NOT NULL,expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, pass_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'rep', created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS api_keys(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, key_hash TEXT UNIQUE NOT NULL, label TEXT, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mailboxes(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, provider TEXT NOT NULL, email TEXT NOT NULL,
  secret_enc TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', daily_limit INTEGER NOT NULL DEFAULT 30,
  last_sync INTEGER, last_error TEXT, created_at INTEGER NOT NULL, UNIQUE(user_id, email));
CREATE TABLE IF NOT EXISTS leads(
  id INTEGER PRIMARY KEY, owner_id INTEGER, company TEXT, domain TEXT, industry TEXT, size INTEGER, country TEXT,
  contact_name TEXT, first_name TEXT, title TEXT, email TEXT, email_status TEXT NOT NULL DEFAULT 'unknown',
  linkedin TEXT, phone TEXT, stage TEXT NOT NULL DEFAULT 'new', score INTEGER NOT NULL DEFAULT 0,
  score_reasons TEXT, fit_reason TEXT, source TEXT, notes TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS leads_email ON leads(email);
CREATE INDEX IF NOT EXISTS leads_domain ON leads(domain);
CREATE TABLE IF NOT EXISTS signals(
  id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, url TEXT,
  detected_at INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE(lead_id, kind, text));
CREATE TABLE IF NOT EXISTS sequences(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, steps TEXT NOT NULL, created_by INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS enrollments(
  id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, sequence_id INTEGER NOT NULL, mailbox_id INTEGER,
  step INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active', next_at INTEGER NOT NULL,
  thread_id TEXT, last_provider_id TEXT, root_subject TEXT, created_at INTEGER NOT NULL, UNIQUE(lead_id, sequence_id));
CREATE TABLE IF NOT EXISTS send_attempts(
  enrollment_id INTEGER NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE, step INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('sending','sent','uncertain')), claimed_at INTEGER NOT NULL,
  PRIMARY KEY(enrollment_id,step));
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, lead_id INTEGER, enrollment_id INTEGER, mailbox_id INTEGER, direction TEXT NOT NULL,
  provider_id TEXT, thread_id TEXT, rfc_id TEXT, subject TEXT, snippet TEXT, at INTEGER NOT NULL,
  UNIQUE(mailbox_id, provider_id));
CREATE TABLE IF NOT EXISTS suppressions(email TEXT PRIMARY KEY, reason TEXT, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity(
  id INTEGER PRIMARY KEY, lead_id INTEGER, user_id INTEGER, kind TEXT NOT NULL, text TEXT, at INTEGER NOT NULL);
`;

const privateSchema = `
CREATE TABLE IF NOT EXISTS sf_workspaces (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sf_members (
 id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL REFERENCES sf_workspaces(id) ON DELETE CASCADE,
 email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, role TEXT NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_by_space ON sf_members(space);
CREATE TABLE IF NOT EXISTS sf_member_sessions (
 key_hash TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES sf_members(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_session_member ON sf_member_sessions(member);
`;

const require = createRequire(import.meta.url);
export function openDb(file) {
  if (db) db.close();
  db = undefined;
  const remote = !file && process.env.VERCEL === '1';
  if (remote) {
    const { url, authToken } = remoteDatabaseConfig();
    const Libsql = require('libsql');
    db = new Libsql(url, { authToken });
    db.exec('PRAGMA foreign_keys=ON');
  } else {
    db = new DatabaseSync(file || path.join(cfg().dataDir, 'app.db'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  }
  try {
    // Cold starts share one durable database. Serialize first-time migrations.
    db.exec('CREATE TABLE IF NOT EXISTS sf_schema_migrations(version INTEGER PRIMARY KEY)');
    if (!db.prepare('SELECT 1 FROM sf_schema_migrations WHERE version=1').get()) tx(() => {
      if (db.prepare('SELECT 1 FROM sf_schema_migrations WHERE version=1').get()) return;
      db.exec(SCHEMA);
      db.exec(CRM_SCHEMA);
      db.exec(CRM_BACKFILL);
      db.exec('INSERT INTO sf_schema_migrations(version) VALUES (1)');
    });
    if (!db.prepare('SELECT 1 FROM sf_schema_migrations WHERE version=2').get()) tx(() => {
      if (db.prepare('SELECT 1 FROM sf_schema_migrations WHERE version=2').get()) return;
      db.exec(privateSchema);
      db.exec('INSERT INTO sf_schema_migrations(version) VALUES (2)');
    });
    return db;
  } catch (err) {
    try { db.close(); } catch {}
    db = undefined;
    throw err;
  }
}

export const get = (sql, ...p) => current().prepare(sql).get(...p);
export const all = (sql, ...p) => current().prepare(sql).all(...p);
export const run = (sql, ...p) => current().prepare(sql).run(...p);
export const now = () => Date.now();

export function tx(fn) {
  const db = current();
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

export const DEFAULT_SETTINGS = {
  routing: {},
  icp: {
    keywords: ['voice ai', 'collections', 'conversational ai', 'saas'],
    titles: ['founder', 'ceo', 'cto', 'head of growth', 'vp sales', 'head of sales', 'gtm', 'revenue'],
    countries: [],
    minSize: 2, maxSize: 500,
  },
  sending: { autoSend: false, allowUnverified: false, tz: 'Asia/Kolkata', startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5], minGapSec: 45, optOutLine: 'If this is not relevant, reply "stop" and I will not email again.' },
  enrich: { maxPerDay: 10 },
  sender: { name: '', signoff: '' },
};

export function getSetting(key) {
  const row = get('SELECT value FROM settings WHERE key=?', key);
  const def = DEFAULT_SETTINGS[key];
  if (!row) return def;
  try { return { ...def, ...JSON.parse(row.value) }; } catch { return def; }
}
export function setSetting(key, value) {
  run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
}
export function logActivity(leadId, userId, kind, text) {
  run('INSERT INTO activity(lead_id,user_id,kind,text,at) VALUES(?,?,?,?,?)', leadId ?? null, userId ?? null, kind, text ?? '', now());
}
