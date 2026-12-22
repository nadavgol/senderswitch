/** SQLite (node:sqlite) schema and helpers. Ids are UUIDs; times are epoch milliseconds. */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DEFAULT_DEADLINES } from "../../../packages/engine/src/index.ts";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','cutover','pack')),
  tenant_limit INTEGER NOT NULL DEFAULT 1,
  stripe_customer_id TEXT, stripe_subscription_id TEXT, api_key_hash TEXT UNIQUE,
  alert_email TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner','tech','viewer')), created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS magic_links (token_hash TEXT PRIMARY KEY, email TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ms_tenant_id TEXT, display_name TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'upload',
  enforcement TEXT NOT NULL DEFAULT 'unknown', context_json TEXT NOT NULL DEFAULT '{}', summary_json TEXT NOT NULL DEFAULT '{}',
  runs_count INTEGER NOT NULL DEFAULT 0, last_run_at INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  kind TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, stats_json TEXT NOT NULL DEFAULT '{}', llm_tokens INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS senders (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  address TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'found',
  applied_at INTEGER, applied_by TEXT, applied_note TEXT,
  confirmed_json TEXT, rejected_json TEXT NOT NULL DEFAULT '[]',
  rows_json TEXT NOT NULL DEFAULT '{}', analysis_json TEXT NOT NULL DEFAULT '{}',
  first_seen_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  UNIQUE (tenant_id, address)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES senders(id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL, revoked_at INTEGER,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','submitted','accepted','rejected')),
  submitted_json TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS exemption_lists (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE, account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft', submitted_by TEXT, submitted_at INTEGER
);
CREATE TABLE IF NOT EXISTS exemption_items (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, sender_id TEXT NOT NULL REFERENCES senders(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL, owner_name TEXT, target_end_date TEXT, excluded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, sender_id)
);
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  sender_address TEXT, kind TEXT NOT NULL, severity TEXT NOT NULL, message TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS share_links (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, redacted INTEGER NOT NULL DEFAULT 1, expires_at INTEGER NOT NULL, revoked_at INTEGER, views INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, run_id TEXT, model TEXT NOT NULL, purpose TEXT NOT NULL,
  tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, ok INTEGER NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tenant_id TEXT, actor TEXT NOT NULL, action TEXT NOT NULL,
  target_type TEXT, target_id TEXT, detail_json TEXT NOT NULL DEFAULT '{}', result TEXT NOT NULL DEFAULT 'ok', at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deadline_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, source_url TEXT, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS alert_confirms (
  token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT, to_email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS processed_events (provider TEXT NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (provider, event_id));
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL);

-- The audit log is append-only. Rows can only go when the whole account has been deleted.
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_events BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_events
  WHEN EXISTS (SELECT 1 FROM accounts WHERE id = OLD.account_id) BEGIN SELECT RAISE(ABORT, 'audit_events is append-only'); END;

CREATE INDEX IF NOT EXISTS idx_tenants_account ON tenants(account_id);
CREATE INDEX IF NOT EXISTS idx_senders_tenant ON senders(tenant_id);
CREATE INDEX IF NOT EXISTS idx_audit_account ON audit_events(account_id, at);
CREATE INDEX IF NOT EXISTS idx_alerts_account ON alerts(account_id, created_at);
CREATE INDEX IF NOT EXISTS idx_llm_account ON llm_calls(account_id, created_at);
`;

let instance: DatabaseSync | null = null;

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const d = new DatabaseSync(path);
  d.exec(SCHEMA);
  // Databases made before outbox rows were tied to an account.
  if (!d.prepare("PRAGMA table_info(outbox)").all().some((c) => c.name === "account_id")) d.exec("ALTER TABLE outbox ADD COLUMN account_id TEXT");
  instance = d;
  // Deadlines live in a table, never in code: Microsoft has moved them before.
  const now = Date.now();
  const seed = d.prepare("INSERT OR IGNORE INTO deadline_config (key, value, source_url, updated_at) VALUES (?, ?, ?, ?)");
  seed.run("enforcement_start", DEFAULT_DEADLINES.enforcement_start, DEFAULT_DEADLINES.sources.enforcement_start ?? null, now);
  seed.run("exemption_end", DEFAULT_DEADLINES.exemption_end, DEFAULT_DEADLINES.sources.exemption_end ?? null, now);
  seed.run("exemption_cap", String(DEFAULT_DEADLINES.exemption_cap), DEFAULT_DEADLINES.sources.exemption_end ?? null, now);
  return d;
}
export function db(): DatabaseSync {
  if (!instance) throw new Error("database not opened");
  return instance;
}
type Row = Record<string, any>;
export function one<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined {
  return db().prepare(sql).get(...params) as T | undefined;
}
export function all<T = Row>(sql: string, ...params: SQLInputValue[]): T[] {
  return db().prepare(sql).all(...params) as T[];
}
export function run(sql: string, ...params: SQLInputValue[]) {
  return db().prepare(sql).run(...params);
}
let depth = 0;
export function tx<T>(fn: () => T): T {
  const d = db();
  if (depth > 0) return fn();
  d.exec("BEGIN IMMEDIATE");
  depth++;
  try {
    const r = fn();
    d.exec("COMMIT");
    return r;
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  } finally {
    depth--;
  }
}
