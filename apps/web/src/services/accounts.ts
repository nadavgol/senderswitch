/** Accounts, users, sessions, magic links, the audit log, email and the deadline table. No passwords. */
import type { Deadlines } from "../../../../packages/engine/src/index.ts";
import { clock } from "../clock.ts";
import { config } from "../config.ts";
import { randomToken, tokenHash, uuid } from "../crypto.ts";
import { all, one, run, tx } from "../db.ts";

const SESSION_TTL = 30 * 86_400_000;
const MAGIC_TTL = 15 * 60_000;

export interface Account {
  id: string;
  name: string;
  plan: "free" | "cutover" | "pack";
  tenant_limit: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  alert_email: string | null;
}
export interface SessionUser {
  id: string;
  email: string;
  role: "owner" | "tech" | "viewer";
  csrf: string;
  account: Account;
}

export const normEmail = (e: string) => e.trim().toLowerCase();
export const validEmail = (e: string) => /^[^@\s<>"']{1,64}@[^@\s<>"']{1,190}\.[a-z]{2,}$/i.test(e.trim());

export function rateLimit(key: string, max: number, windowMs: number): boolean {
  const now = clock.now();
  const row = one<{ window_start: number; count: number }>("SELECT * FROM rate_limits WHERE key = ?", key);
  if (!row || now - row.window_start >= windowMs) {
    run("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = 1", key, now);
    return true;
  }
  if (row.count >= max) return false;
  run("UPDATE rate_limits SET count = count + 1 WHERE key = ?", key);
  return true;
}

// ---------- audit log (append-only: the database refuses updates and deletes) ----------

export function audit(accountId: string, actor: string, action: string, opts: { tenantId?: string | null; targetType?: string; targetId?: string; detail?: Record<string, unknown>; result?: "ok" | "skipped" | "failed" } = {}) {
  run(
    "INSERT INTO audit_events (id, account_id, tenant_id, actor, action, target_type, target_id, detail_json, result, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    uuid(),
    accountId,
    opts.tenantId ?? null,
    actor,
    action,
    opts.targetType ?? null,
    opts.targetId ?? null,
    JSON.stringify(opts.detail ?? {}),
    opts.result ?? "ok",
    clock.now(),
  );
}

// ---------- email (Resend when configured; every send is recorded in the outbox) ----------

const OUTBOX_TTL = 30 * 86_400_000;

/**
 * The outbox keeps who was written to and when. The body is kept only in local use with no email
 * provider, because sign-in and confirmation emails contain working links.
 */
export async function sendEmail(to: string, subject: string, body: string, accountId: string | null = null): Promise<void> {
  const safe = (s: string) => s.replace(/[\r\n]+/g, " ").trim();
  if (!validEmail(to)) throw new Error("invalid recipient");
  const keepBody = !config.production && !config.email.resendKey;
  run("INSERT INTO outbox (account_id, to_email, subject, body, at) VALUES (?, ?, ?, ?, ?)", accountId, safe(to), safe(subject).slice(0, 200), keepBody ? body : "", clock.now());
  run("DELETE FROM outbox WHERE at < ?", clock.now() - OUTBOX_TTL);
  if (!config.email.resendKey) return;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.email.resendKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: config.email.from, to: [safe(to)], subject: safe(subject).slice(0, 200), text: body }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}`);
}

/** A client name made safe for outgoing email: one short line that no mail program turns into a link. */
export const plainName = (s: string) => s.replace(/[^\p{L}\p{N} &'(),-]+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 60) || "a client";

// ---------- alert address (used only after its owner opens an emailed link) ----------

const ALERT_CONFIRM_TTL = 24 * 3_600_000;

/** Replaces any earlier unconfirmed address for the account and returns the link to send to the new one. */
export function createAlertConfirm(accountId: string, email: string): string {
  const token = randomToken(32);
  run("DELETE FROM alert_confirms WHERE account_id = ? OR expires_at < ?", accountId, clock.now());
  run("INSERT INTO alert_confirms (token_hash, account_id, email, expires_at) VALUES (?, ?, ?, ?)", tokenHash(token), accountId, normEmail(email), clock.now() + ALERT_CONFIRM_TTL);
  return `${config.appUrl}/alerts/verify?token=${token}`;
}
export const pendingAlertEmail = (accountId: string) => one<{ email: string }>("SELECT email FROM alert_confirms WHERE account_id = ? AND expires_at >= ?", accountId, clock.now())?.email ?? null;
export function setAlertEmail(accountId: string, email: string | null) {
  run("DELETE FROM alert_confirms WHERE account_id = ?", accountId);
  run("UPDATE accounts SET alert_email = ? WHERE id = ?", email, accountId);
}
export function consumeAlertConfirm(token: string): boolean {
  if (!token || token.length > 100) return false;
  const row = one<{ account_id: string; email: string; expires_at: number }>("SELECT * FROM alert_confirms WHERE token_hash = ?", tokenHash(token));
  if (!row || row.expires_at < clock.now()) return false;
  setAlertEmail(row.account_id, row.email);
  audit(row.account_id, "alert_recipient", "settings.alert_email_confirmed");
  return true;
}

// ---------- sign-in ----------

export function createMagicLink(email: string): string {
  const token = randomToken(32);
  const now = clock.now();
  run("INSERT INTO magic_links (token_hash, email, expires_at) VALUES (?, ?, ?)", tokenHash(token), normEmail(email), now + MAGIC_TTL);
  run("DELETE FROM magic_links WHERE expires_at < ?", now - 86_400_000);
  return `${config.appUrl}/auth/verify?token=${token}`;
}

/** Single use, 15 minutes. Creates the user and a free account on first sign-in. Returns a new session id. */
export function consumeMagicLink(token: string): string | null {
  if (!token || token.length > 100) return null;
  const h = tokenHash(token);
  const row = one<{ email: string; expires_at: number; used_at: number | null }>("SELECT * FROM magic_links WHERE token_hash = ?", h);
  if (!row || row.used_at || row.expires_at < clock.now()) return null;
  if (Number(run("UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL", clock.now(), h).changes) !== 1) return null;
  return createSession(ensureUser(row.email));
}

export function ensureUser(email: string): string {
  const e = normEmail(email);
  const existing = one<{ id: string }>("SELECT id FROM users WHERE email = ?", e);
  if (existing) return existing.id;
  return tx(() => {
    const now = clock.now();
    const accountId = uuid();
    const userId = uuid();
    run("INSERT INTO accounts (id, name, plan, tenant_limit, alert_email, created_at) VALUES (?, ?, 'free', ?, ?, ?)", accountId, e.split("@")[1] ?? "My MSP", config.free.tenants, e, now);
    run("INSERT INTO users (id, account_id, email, role, created_at) VALUES (?, ?, ?, 'owner', ?)", userId, accountId, e, now);
    audit(accountId, userId, "account.created");
    return userId;
  });
}

export function createSession(userId: string): string {
  const sid = randomToken(32);
  const now = clock.now();
  run("INSERT INTO sessions (id_hash, user_id, csrf, expires_at) VALUES (?, ?, ?, ?)", tokenHash(sid), userId, randomToken(24), now + SESSION_TTL);
  run("DELETE FROM sessions WHERE expires_at < ?", now);
  return sid;
}

export function sessionUser(sid: string | undefined): SessionUser | null {
  if (!sid || sid.length > 200) return null;
  const r = one<any>("SELECT u.id, u.email, u.role, u.account_id, s.csrf, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?", tokenHash(sid));
  if (!r || r.expires_at < clock.now()) return null;
  const account = getAccount(r.account_id);
  return account ? { id: r.id, email: r.email, role: r.role, csrf: r.csrf, account } : null;
}
export function logout(sid: string | undefined) {
  if (sid) run("DELETE FROM sessions WHERE id_hash = ?", tokenHash(sid));
}

export const getAccount = (id: string) => one<Account>("SELECT id, name, plan, tenant_limit, stripe_customer_id, stripe_subscription_id, alert_email FROM accounts WHERE id = ?", id);

/** Rotates the account's upload API key and returns the new one. Only its hash is stored. */
export function rotateApiKey(accountId: string): string {
  const key = `ssw_${randomToken(30)}`;
  run("UPDATE accounts SET api_key_hash = ? WHERE id = ?", tokenHash(key), accountId);
  return key;
}
export function accountForApiKey(key: string | undefined): Account | null {
  if (!key || !key.startsWith("ssw_") || key.length > 100) return null;
  return one<Account>("SELECT id, name, plan, tenant_limit, stripe_customer_id, stripe_subscription_id, alert_email FROM accounts WHERE api_key_hash = ?", tokenHash(key)) ?? null;
}

/** Deletes the account and everything it owns, including its audit log. */
export function deleteAccount(accountId: string) {
  tx(() => {
    // Sign-in emails are sent before an account is known, so they are matched by address.
    for (const u of all<{ email: string }>("SELECT email FROM users WHERE account_id = ?", accountId)) {
      run("DELETE FROM outbox WHERE to_email = ?", u.email);
      run("DELETE FROM magic_links WHERE email = ?", u.email);
    }
    run("DELETE FROM outbox WHERE account_id = ?", accountId);
    run("DELETE FROM accounts WHERE id = ?", accountId);
    for (const t of ["audit_events", "alerts", "llm_calls", "share_links", "runs"]) run(`DELETE FROM ${t} WHERE account_id = ?`, accountId);
  });
}

// ---------- deadlines ----------

export function deadlines(): Deadlines {
  const rows = Object.fromEntries(all<{ key: string; value: string }>("SELECT key, value FROM deadline_config").map((r) => [r.key, r.value]));
  return { enforcement_start: rows.enforcement_start!, exemption_end: rows.exemption_end!, exemption_cap: Number(rows.exemption_cap) };
}
export function setDeadline(key: "enforcement_start" | "exemption_end" | "exemption_cap", value: string, sourceUrl: string | null) {
  run("UPDATE deadline_config SET value = ?, source_url = COALESCE(?, source_url), updated_at = ? WHERE key = ?", value, sourceUrl, clock.now(), key);
}
export const daysUntil = (day: string) => Math.ceil((Date.parse(day) - clock.now()) / 86_400_000);
