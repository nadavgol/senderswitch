/**
 * Runs: take an upload, minimise it, merge it with what is already known about the tenant, analyse,
 * and store the result. Also the human steps around a run: marking a fix applied, the "Confirm this
 * device" link, the exemption list and share links.
 */
import {
  analyse,
  CATALOG,
  csvToBundle,
  minimise,
  parseBundle,
  ParseError,
  type Bundle,
  type ConfirmedFacts,
  type DeviceKind,
  type PriorSender,
  type SenderResult,
  type SignInRow,
  type SmtpAuthRow,
  type TenantAnalysis,
  type TraceRow,
} from "../../../../packages/engine/src/index.ts";
import { clock } from "../clock.ts";
import { config } from "../config.ts";
import { randomToken, tokenHash, uuid } from "../crypto.ts";
import { all, one, run, tx } from "../db.ts";
import { audit, deadlines, plainName, rateLimit, sendEmail, type Account } from "./accounts.ts";
import { runMatcher } from "./llm.ts";

export class UserError extends Error {}
export class PlanLimit extends UserError {}

const DAY = 86_400_000;
const MAX_TRACE_PER_SENDER = 400;
const MAX_SIGNINS_PER_SENDER = 400;

interface StoredRows {
  auth: SmtpAuthRow[];
  signIns: SignInRow[];
  trace: TraceRow[];
  mailbox: Bundle["mailboxes"][number] | null;
}
interface TenantContext {
  name: string;
  accepted_domains: string[];
  sources: Bundle["sources"];
  transport: Bundle["transport"];
  generated_at: string;
}
export interface TenantRow {
  id: string;
  account_id: string;
  ms_tenant_id: string | null;
  display_name: string;
  enforcement: string;
  context_json: string;
  summary_json: string;
  runs_count: number;
  last_run_at: number | null;
}
export interface SenderRow {
  id: string;
  tenant_id: string;
  account_id: string;
  address: string;
  status: PriorSender["status"];
  applied_at: number | null;
  applied_note: string | null;
  confirmed_json: string | null;
  rejected_json: string;
  rows_json: string;
  analysis_json: string;
}
export const parseAnalysis = (s: SenderRow) => JSON.parse(s.analysis_json) as SenderResult;

// Every lookup is scoped to the account. A row in another account is indistinguishable from a missing one.
export const getTenant = (accountId: string, id: string) => one<TenantRow>("SELECT * FROM tenants WHERE id = ? AND account_id = ?", id, accountId);
export const getSender = (accountId: string, id: string) => one<SenderRow>("SELECT * FROM senders WHERE id = ? AND account_id = ?", id, accountId);
export const listTenants = (accountId: string) => all<TenantRow>("SELECT * FROM tenants WHERE account_id = ? ORDER BY display_name", accountId);
export const listSenders = (accountId: string, tenantId: string) => all<SenderRow>("SELECT * FROM senders WHERE tenant_id = ? AND account_id = ? ORDER BY address", tenantId, accountId);

function mergeRows(old: StoredRows | null, next: StoredRows): StoredRows {
  const by = <T>(rows: T[], key: (r: T) => string) => [...new Map(rows.map((r) => [key(r), r])).values()];
  const auth = by([...(old?.auth ?? []), ...next.auth], (r) => `${r.day}|${r.auth}|${r.window_days ?? 1}`);
  const signIns = by([...(old?.signIns ?? []), ...next.signIns], (r) => `${r.time}|${r.ip}|${r.success}`).sort((a, b) => a.time.localeCompare(b.time)).slice(-MAX_SIGNINS_PER_SENDER);
  const trace = by([...(old?.trace ?? []), ...next.trace], (r) => `${r.time}|${r.subject}|${r.recipient}`).sort((a, b) => a.time.localeCompare(b.time)).slice(-MAX_TRACE_PER_SENDER);
  return { auth, signIns, trace, mailbox: next.mailbox ?? old?.mailbox ?? null };
}

function priorOf(s: SenderRow): PriorSender {
  return {
    status: s.status,
    applied_day: s.applied_at ? new Date(s.applied_at).toISOString().slice(0, 10) : null,
    confirmed: s.confirmed_json ? (JSON.parse(s.confirmed_json) as ConfirmedFacts) : null,
    rejected: JSON.parse(s.rejected_json) as PriorSender["rejected"],
  };
}

/** Rebuilds a bundle from the minimised rows stored for a tenant. */
function storedBundle(tenant: TenantRow, senders: SenderRow[]): Bundle {
  const ctx = JSON.parse(tenant.context_json) as TenantContext;
  const rows = senders.map((s) => ({ address: s.address, r: JSON.parse(s.rows_json) as StoredRows }));
  return {
    schema_version: 1,
    generated_at: ctx.generated_at,
    tenant: { id: tenant.ms_tenant_id, name: tenant.display_name, accepted_domains: ctx.accepted_domains },
    sources: ctx.sources,
    transport: ctx.transport,
    mailboxes: rows.flatMap((x) => (x.r.mailbox ? [x.r.mailbox] : [])),
    smtp_auth: rows.flatMap((x) => x.r.auth ?? []),
    sign_ins: rows.flatMap((x) => x.r.signIns ?? []),
    trace: rows.flatMap((x) => x.r.trace ?? []),
  };
}

function summarise(a: TenantAnalysis, statuses: Map<string, string>) {
  const open = a.senders.filter((s) => !["verified_clear", "done"].includes(statuses.get(s.address) ?? "found"));
  const band = (b: string) => open.filter((s) => s.devices[0]?.hypothesis.confidence === b).length;
  return { senders_left: open.length, high: band("high"), medium: band("medium"), low: band("low"), needs_fact: open.filter((s) => s.needs_fact).length, already_oauth: a.already_oauth, source_notes: a.source_notes, exempt_candidates: a.exemptions.filter((e) => e.included).length };
}

/** Analyses a bundle against stored state and writes the outcome. Used for uploads and for re-analysis. */
async function analyseAndStore(account: Account, tenant: TenantRow, bundle: Bundle, actor: string, kind: string, incoming: Map<string, StoredRows> | null): Promise<{ runId: string; analysis: TenantAnalysis }> {
  const runId = uuid();
  const started = clock.now();
  const existing = new Map(listSenders(account.id, tenant.id).map((s) => [s.address, s]));
  const prior = new Map([...existing].map(([addr, s]) => [addr, priorOf(s)]));
  const llm = runMatcher(account.id, runId);
  run("INSERT INTO runs (id, tenant_id, account_id, kind, started_at) VALUES (?, ?, ?, ?, ?)", runId, tenant.id, account.id, kind, started);
  const llmLog: { address: string; ok: boolean; error?: string }[] = [];
  const analysis = await analyse(bundle, { catalog: CATALOG, deadlines: deadlines(), prior, matcher: llm?.matcher, allowLlm: llm?.allow, onLlm: (e) => llmLog.push(e) });

  const now = clock.now();
  const statuses = new Map<string, string>();
  tx(() => {
    for (const s of analysis.senders) {
      const row = existing.get(s.address);
      const ready = !!s.devices[0]?.plan.route;
      let status: PriorSender["status"] = row?.status ?? "found";
      let appliedAt = row?.applied_at ?? null;
      let rejected = row?.rejected_json ?? "[]";
      let confirmed = row?.confirmed_json ?? null;
      if (s.reopened) {
        // On a shared mailbox nothing was disproved: every device is simply unchecked again.
        if (s.reopened.shared && confirmed) {
          const c = JSON.parse(confirmed) as ConfirmedFacts;
          confirmed = JSON.stringify({ ...c, devices: c.devices?.map((d) => ({ ...d, done_day: null })) });
        } else rejected = JSON.stringify([...(JSON.parse(rejected) as unknown[]), s.reopened]);
        status = "found";
        appliedAt = null;
        audit(account.id, "agent", "verification.reopened", { tenantId: tenant.id, targetType: "sender", targetId: row?.id, detail: { rejected: s.reopened, check: s.verification?.detail } });
      } else if (s.verification?.outcome === "clear") {
        status = "verified_clear";
        audit(account.id, "agent", "verification.clear", { tenantId: tenant.id, targetType: "sender", targetId: row?.id, detail: { check: s.verification.detail } });
      }
      if (status === "found" || status === "planned" || status === "needs_review") status = s.needs_review ? "needs_review" : ready ? "planned" : "found";
      statuses.set(s.address, status);
      const rows = incoming ? mergeRows(row ? (JSON.parse(row.rows_json) as StoredRows) : null, incoming.get(s.address) ?? { auth: [], signIns: [], trace: [], mailbox: null }) : null;
      const before = row ? parseAnalysis(row).devices?.[0]?.plan?.route : undefined;
      const after = s.devices[0]?.plan.route ?? null;
      if (row) {
        run("UPDATE senders SET status = ?, applied_at = ?, rejected_json = ?, confirmed_json = ?, analysis_json = ?, rows_json = COALESCE(?, rows_json), updated_at = ? WHERE id = ?", status, appliedAt, rejected, confirmed, JSON.stringify(s), rows ? JSON.stringify(rows) : null, now, row.id);
        if (before !== undefined && before !== after) audit(account.id, "agent", "plan.changed", { tenantId: tenant.id, targetType: "sender", targetId: row.id, detail: { before: before ?? null, after, evidence_ids: s.devices[0]?.hypothesis.cited_evidence_ids ?? [] } });
      } else {
        const id = uuid();
        run("INSERT INTO senders (id, tenant_id, account_id, address, status, rows_json, analysis_json, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", id, tenant.id, account.id, s.address, status, JSON.stringify(rows ?? {}), JSON.stringify(s), now, now);
        audit(account.id, "agent", "sender.found", { tenantId: tenant.id, targetType: "sender", targetId: id, detail: { route: after, confidence: s.devices[0]?.hypothesis.confidence ?? null, evidence_ids: s.devices[0]?.hypothesis.cited_evidence_ids ?? [] } });
      }
    }
    for (const e of llmLog) audit(account.id, "agent", "llm.match", { tenantId: tenant.id, targetType: "sender", detail: { sender: e.address, error: e.error ?? null }, result: e.ok ? "ok" : "failed" });
    const skipped = analysis.senders.filter((s) => s.awaiting_analysis).length;
    if (skipped && llm) audit(account.id, "agent", "llm.skipped", { tenantId: tenant.id, detail: { senders: skipped, reason: "spend cap reached" }, result: "skipped" });

    const tokens = Number(one<{ n: number }>("SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS n FROM llm_calls WHERE run_id = ?", runId)?.n ?? 0);
    const summary = summarise(analysis, statuses);
    // Senders already on OAuth are counted, not stored, so a recompute from stored rows cannot see them: keep the last count.
    if (!incoming) summary.already_oauth = Number((JSON.parse(tenant.summary_json) as { already_oauth?: number }).already_oauth ?? summary.already_oauth);
    const ctx: TenantContext = { name: tenant.display_name, accepted_domains: analysis.tenant.accepted_domains, sources: analysis.sources, transport: bundle.transport ?? null, generated_at: bundle.generated_at };
    run("UPDATE tenants SET enforcement = ?, context_json = ?, summary_json = ?, runs_count = runs_count + ?, last_run_at = ?, ms_tenant_id = COALESCE(ms_tenant_id, ?) WHERE id = ?", analysis.enforcement, JSON.stringify(ctx), JSON.stringify(summary), incoming ? 1 : 0, now, bundle.tenant.id ?? null, tenant.id);
    run("UPDATE runs SET finished_at = ?, stats_json = ?, llm_tokens = ? WHERE id = ?", now, JSON.stringify({ ...summary, sources: analysis.sources }), tokens, runId);
    audit(account.id, actor, `run.${kind}`, { tenantId: tenant.id, targetType: "run", targetId: runId, detail: { sources: analysis.sources, senders: analysis.senders.length, llm_tokens: tokens } });
  });

  await raiseAlerts(account, tenant, analysis);
  return { runId, analysis };
}

/** Stores each alert once per sender per 24 hours and emails the account's alert address. */
async function raiseAlerts(account: Account, tenant: TenantRow, analysis: TenantAnalysis) {
  const dl = deadlines();
  // The engine leaves the client's name out. It comes from an uploaded file, so it is cleaned before use.
  const list = analysis.alerts.map((x) => (x.kind === "enforcement_detected" ? { ...x, message: `${plainName(tenant.display_name)}: ${x.message}` } : x));
  const daysLeft = Math.ceil((Date.parse(dl.exemption_end) - clock.now()) / DAY);
  if (daysLeft <= 14 && daysLeft >= 0) {
    const exempt = all<{ address: string }>("SELECT address FROM senders WHERE tenant_id = ? AND status = 'exempted'", tenant.id);
    if (exempt.length) list.push({ kind: "exemption_expiring", severity: "warning", address: null, message: `${exempt.length} exempted ${exempt.length === 1 ? "mailbox" : "mailboxes"} in ${plainName(tenant.display_name)} lose the exemption on ${dl.exemption_end}, in ${daysLeft} days.` });
  }
  const bucket = Math.floor(clock.now() / DAY);
  const fresh: typeof list = [];
  for (const a of list) {
    const key = `${tenant.id}|${a.kind}|${a.address ?? "-"}|${bucket}`;
    const ins = run("INSERT OR IGNORE INTO alerts (id, account_id, tenant_id, sender_address, kind, severity, message, dedupe_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", uuid(), account.id, tenant.id, a.address, a.kind, a.severity, a.message, key, clock.now());
    if (Number(ins.changes) === 1) fresh.push(a);
  }
  // New-sender notices on a first run would be noise: the report itself is the notice.
  const worth = fresh.filter((a) => a.kind !== "new_sender" || tenant.runs_count > 0);
  if (!worth.length || !account.alert_email) return;
  if (!rateLimit(`alert-account:${account.id}`, 50, DAY) || !rateLimit(`alert-to:${account.alert_email}`, 50, DAY)) {
    audit(account.id, "agent", "alert.sent", { tenantId: tenant.id, detail: { reason: "daily alert email limit reached" }, result: "skipped" });
    return;
  }
  const urgent = worth.some((a) => a.severity === "urgent");
  try {
    await sendEmail(account.alert_email, `${urgent ? "Urgent: " : ""}${worth.length} SenderSwitch ${worth.length === 1 ? "alert" : "alerts"} for ${plainName(tenant.display_name)}`, `${worth.map((a) => `- ${a.message}`).join("\n")}\n\n${config.appUrl}/app/tenants/${tenant.id}`, account.id);
    audit(account.id, "agent", "alert.sent", { tenantId: tenant.id, detail: { kinds: worth.map((a) => a.kind), via: ["email"] } });
  } catch (e) {
    audit(account.id, "agent", "alert.sent", { tenantId: tenant.id, detail: { error: String(e) }, result: "failed" });
  }
}

export interface UploadInput {
  filename: string;
  text: string;
  /** Needed for a raw report CSV, which does not name its tenant. */
  tenantName?: string;
  periodDays?: number;
  /** Upload into this tenant (a re-check). */
  tenantId?: string;
}

export async function ingestUpload(account: Account, actor: string, input: UploadInput): Promise<{ tenantId: string; runId: string }> {
  const text = input.text.trim();
  if (!text) throw new UserError("The file is empty.");
  let bundle: Bundle;
  let kind: string;
  try {
    if (text.startsWith("{")) {
      bundle = parseBundle(text);
      kind = "bundle";
    } else {
      const existing = input.tenantId ? getTenant(account.id, input.tenantId) : undefined;
      const name = (input.tenantName ?? existing?.display_name ?? "").trim().slice(0, 120);
      if (!name) throw new UserError("Give the client a name. The report CSV does not say which tenant it came from.");
      const period = [7, 30, 90].includes(input.periodDays ?? 0) ? input.periodDays! : 90;
      const domains = existing ? (JSON.parse(existing.context_json) as TenantContext).accepted_domains : undefined;
      bundle = csvToBundle(text, { tenantName: name, acceptedDomains: domains, now: new Date(clock.now()).toISOString(), periodDays: period });
      kind = "csv";
    }
  } catch (e) {
    if (e instanceof ParseError) throw new UserError(e.message);
    throw e;
  }
  // Minimise before anything is analysed or stored: raw subjects and recipients never leave this function.
  bundle = minimise(bundle);

  let tenant =
    (input.tenantId ? getTenant(account.id, input.tenantId) : undefined) ??
    (bundle.tenant.id ? one<TenantRow>("SELECT * FROM tenants WHERE account_id = ? AND ms_tenant_id = ?", account.id, bundle.tenant.id) : undefined) ??
    one<TenantRow>("SELECT * FROM tenants WHERE account_id = ? AND lower(display_name) = lower(?)", account.id, bundle.tenant.name);
  if (input.tenantId && !tenant) throw new UserError("That client was not found.");
  if (!tenant) {
    const count = listTenants(account.id).length;
    if (count >= account.tenant_limit) {
      throw new PlanLimit(account.plan === "free" ? "The free plan covers one client tenant. Upgrade to add the rest and see them side by side." : `Your plan covers ${account.tenant_limit} tenants. Add more in Billing.`);
    }
    const id = uuid();
    run("INSERT INTO tenants (id, account_id, ms_tenant_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)", id, account.id, bundle.tenant.id ?? null, bundle.tenant.name, clock.now());
    tenant = getTenant(account.id, id)!;
    audit(account.id, actor, "tenant.created", { tenantId: id, detail: { source: kind } });
  } else if (account.plan === "free" && tenant.runs_count >= config.free.runs) {
    throw new PlanLimit(`The free plan includes one full run and ${config.free.runs - 1} re-checks. Upgrade to keep checking this client until every sender is clear.`);
  }

  // A CSV-only re-check must not wipe out what an earlier, fuller upload established.
  const old = tenant.runs_count ? (JSON.parse(tenant.context_json) as TenantContext) : null;
  if (old) {
    for (const [k, v] of Object.entries(old.sources)) if (v?.status === "ok" && bundle.sources[k as keyof Bundle["sources"]]?.status !== "ok") bundle.sources[k as keyof Bundle["sources"]] = v;
    if (!bundle.transport) bundle.transport = old.transport;
    bundle.tenant.accepted_domains = [...new Set([...old.accepted_domains, ...bundle.tenant.accepted_domains])];
  }

  const incoming = new Map<string, StoredRows>();
  const slot = (addr: string) => {
    let r = incoming.get(addr);
    if (!r) incoming.set(addr, (r = { auth: [], signIns: [], trace: [], mailbox: null }));
    return r;
  };
  for (const r of bundle.smtp_auth) slot(r.sender).auth.push(r);
  for (const s of bundle.sign_ins) slot(s.sender).signIns.push(s);
  for (const t of bundle.trace) if (incoming.has(t.sender)) slot(t.sender).trace.push(t);
  for (const m of bundle.mailboxes) if (incoming.has(m.address)) slot(m.address).mailbox = m;

  // Analyse the merged picture: what was already stored plus this upload.
  const stored = listSenders(account.id, tenant.id);
  const merged = new Map<string, StoredRows>();
  for (const s of stored) merged.set(s.address, JSON.parse(s.rows_json) as StoredRows);
  for (const [addr, r] of incoming) merged.set(addr, mergeRows(merged.get(addr) ?? null, r));
  const full: Bundle = {
    ...bundle,
    mailboxes: [...merged.values()].flatMap((r) => (r.mailbox ? [r.mailbox] : [])),
    smtp_auth: [...merged.values()].flatMap((r) => r.auth ?? []),
    sign_ins: [...merged.values()].flatMap((r) => r.signIns ?? []),
    trace: [...merged.values()].flatMap((r) => r.trace ?? []),
  };
  const { runId } = await analyseAndStore(account, tenant, full, actor, kind, incoming);
  return { tenantId: tenant.id, runId };
}

/** Recomputes a tenant from stored rows, for example after a confirmation is accepted. */
export async function reanalyse(account: Account, tenantId: string, actor: string) {
  const tenant = getTenant(account.id, tenantId);
  if (!tenant) throw new UserError("That client was not found.");
  return analyseAndStore(account, tenant, storedBundle(tenant, listSenders(account.id, tenantId)), actor, "reanalyse", null);
}

/** The latest analysis for a tenant, assembled from what is stored. */
export async function tenantAnalysis(account: Account, tenant: TenantRow): Promise<TenantAnalysis> {
  const senders = listSenders(account.id, tenant.id);
  const prior = new Map(senders.map((s) => [s.address, priorOf(s)]));
  // No matcher here: this only re-reads stored facts so the exemption ranking and source notes are current.
  const fresh = await analyse(storedBundle(tenant, senders), { catalog: CATALOG, deadlines: deadlines(), prior });
  const kept = JSON.parse(tenant.summary_json) as { already_oauth?: number; source_notes?: string[] };
  return { ...fresh, already_oauth: kept.already_oauth ?? fresh.already_oauth, source_notes: kept.source_notes ?? fresh.source_notes, senders: senders.map(parseAnalysis).filter((s) => s.address) };
}

// ---------- human steps ----------

export function markApplied(account: Account, userId: string, senderId: string, note: string) {
  const s = getSender(account.id, senderId);
  if (!s) throw new UserError("That sender was not found.");
  if (!parseAnalysis(s).devices?.[0]?.plan.route) throw new UserError("There is no chosen fix to mark as applied yet. Supply the missing fact first.");
  const shared = parseAnalysis(s).shared;
  if (shared?.state === "yes" && !shared.all_done) throw new UserError(shared.total === null ? "Several devices share this mailbox. Say how many there are and mark each one as moved first." : `This mailbox has ${shared.total} devices and ${shared.done} marked as moved. Mark each one as moved first.`);
  run("UPDATE senders SET status = 'in_progress', applied_at = ?, applied_by = ?, applied_note = ?, updated_at = ? WHERE id = ?", clock.now(), userId, note.slice(0, 500) || null, clock.now(), s.id);
  audit(account.id, userId, "fix.applied", { tenantId: s.tenant_id, targetType: "sender", targetId: s.id, detail: { note: note.slice(0, 500) } });
}

export function createConfirmLink(account: Account, userId: string, senderId: string): string {
  const s = getSender(account.id, senderId);
  if (!s) throw new UserError("That sender was not found.");
  const token = randomToken(24);
  const id = uuid();
  run("INSERT INTO confirmations (id, sender_id, account_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, s.id, account.id, tokenHash(token), clock.now() + 14 * DAY, clock.now());
  audit(account.id, userId, "confirm_link.created", { tenantId: s.tenant_id, targetType: "sender", targetId: s.id, detail: { confirmation: id } });
  return `${config.appUrl}/confirm/${token}`;
}

export interface ConfirmationRow {
  id: string;
  sender_id: string;
  account_id: string;
  status: string;
  submitted_json: string | null;
  expires_at: number;
  revoked_at: number | null;
}
export function confirmationByToken(token: string): (ConfirmationRow & { question: string | null }) | null {
  if (!token || token.length > 80) return null;
  const c = one<ConfirmationRow>("SELECT * FROM confirmations WHERE token_hash = ?", tokenHash(token));
  if (!c || c.revoked_at || c.expires_at < clock.now() || c.status === "accepted" || c.status === "rejected") return null;
  const s = one<SenderRow>("SELECT * FROM senders WHERE id = ?", c.sender_id);
  return s ? { ...c, question: parseAnalysis(s).needs_fact ?? null } : null;
}

export interface Submission {
  device_text: string;
  static_ip: boolean | null;
  external_recipients: boolean | null;
  device_count: number | null;
  /** What the vision model read from the photo, if one was sent. The photo itself is not kept. */
  extracted: { make: string | null; model: string | null; firmware: string | null } | null;
}
export function submitConfirmation(c: ConfirmationRow, sub: Submission) {
  run("UPDATE confirmations SET status = 'submitted', submitted_json = ? WHERE id = ?", JSON.stringify(sub), c.id);
  const s = one<SenderRow>("SELECT * FROM senders WHERE id = ?", c.sender_id);
  audit(c.account_id, "public_form", "confirm_link.submitted", { tenantId: s?.tenant_id, targetType: "sender", targetId: c.sender_id, detail: { confirmation: c.id, photo_read: !!sub.extracted } });
}

export const pendingConfirmations = (accountId: string, senderId: string) => all<ConfirmationRow>("SELECT * FROM confirmations WHERE account_id = ? AND sender_id = ? AND status = 'submitted' ORDER BY created_at DESC", accountId, senderId);

/** Facts from the public form only count once an MSP user accepts them. The plan is then recomputed. */
export async function decideConfirmation(account: Account, userId: string, confirmationId: string, accept: boolean, facts: ConfirmedFacts) {
  const c = one<ConfirmationRow>("SELECT * FROM confirmations WHERE id = ? AND account_id = ? AND status = 'submitted'", confirmationId, account.id);
  if (!c) throw new UserError("That confirmation was not found.");
  const s = getSender(account.id, c.sender_id)!;
  run("UPDATE confirmations SET status = ? WHERE id = ?", accept ? "accepted" : "rejected", c.id);
  audit(account.id, userId, accept ? "confirmation.accepted" : "confirmation.rejected", { tenantId: s.tenant_id, targetType: "sender", targetId: s.id, detail: accept ? { ...facts } : {} });
  if (!accept) return;
  await recordFacts(account, userId, s.id, facts, false);
}

/** Stores facts a person vouches for (make, model, static IP, outside recipients) and recomputes the plan. */
export async function recordFacts(account: Account, userId: string, senderId: string, facts: ConfirmedFacts, log = true) {
  const s = getSender(account.id, senderId);
  if (!s) throw new UserError("That sender was not found.");
  const clean = (v: string | null | undefined) => (v && v.trim() ? v.trim().slice(0, 80) : null);
  const kinds: DeviceKind[] = ["mfp", "scanner", "app", "script", "nas", "backup", "other"];
  const merged: ConfirmedFacts = { ...(s.confirmed_json ? (JSON.parse(s.confirmed_json) as ConfirmedFacts) : {}) };
  if (clean(facts.make)) merged.make = clean(facts.make);
  if (clean(facts.model)) merged.model = clean(facts.model);
  if (clean(facts.firmware)) merged.firmware = clean(facts.firmware);
  if (facts.kind && kinds.includes(facts.kind)) merged.kind = facts.kind;
  if (typeof facts.static_ip === "boolean") merged.static_ip = facts.static_ip;
  if (typeof facts.external_recipients === "boolean") merged.external_recipients = facts.external_recipients;
  if (facts.device_count != null) {
    if (!Number.isInteger(facts.device_count) || facts.device_count < 1 || facts.device_count > MAX_DEVICES) throw new UserError(`Enter a whole number of devices from 1 to ${MAX_DEVICES}.`);
    if (facts.device_count < (merged.devices?.length ?? 0)) throw new UserError(`${merged.devices!.length} devices are already listed on this mailbox. Remove one first.`);
    merged.device_count = facts.device_count;
  }
  // On a shared mailbox a make and model describe one device out of several, so they join the list.
  if (((merged.device_count ?? 1) > 1 || merged.devices?.length) && (merged.make || merged.model)) {
    if (!merged.make || !merged.model) throw new UserError("Give both the make and the model for a device on a shared mailbox.");
    merged.devices = [...(merged.devices ?? []), { id: uuid(), make: merged.make, model: merged.model, firmware: merged.firmware ?? null, kind: merged.kind ?? "mfp", done_day: null }];
    if (merged.devices.length > MAX_DEVICES) throw new UserError(`A mailbox can list up to ${MAX_DEVICES} devices.`);
    if (merged.device_count) merged.device_count = Math.max(merged.device_count, merged.devices.length);
    delete merged.make;
    delete merged.model;
    delete merged.firmware;
    delete merged.kind;
  }
  run("UPDATE senders SET confirmed_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(merged), clock.now(), s.id);
  if (log) audit(account.id, userId, "facts.recorded", { tenantId: s.tenant_id, targetType: "sender", targetId: s.id, detail: { ...facts } });
  await reanalyse(account, s.tenant_id, "agent");
}

const MAX_DEVICES = 20;

/**
 * Changes one device on a shared mailbox: marks it moved or not moved, or removes it from the list.
 * `key` is the id of a recorded device, or "make|model" for one found in the evidence, which is
 * recorded when it is first marked.
 */
export async function updateDevice(account: Account, userId: string, senderId: string, key: string, action: "done" | "undo" | "remove") {
  const s = getSender(account.id, senderId);
  if (!s) throw new UserError("That sender was not found.");
  const confirmed = (s.confirmed_json ? JSON.parse(s.confirmed_json) : {}) as ConfirmedFacts;
  const devices = [...(confirmed.devices ?? [])];
  let device = devices.find((d) => d.id === key);
  if (!device && action === "done") {
    const found = parseAnalysis(s).devices.find((d) => !d.device_id && deviceKey(d) === key)?.hypothesis;
    if (found?.make && found.model) {
      device = { id: uuid(), make: found.make, model: found.model, firmware: null, kind: found.kind, done_day: null };
      devices.push(device);
      // The same device may have been typed in before the mailbox was known to be shared.
      if (confirmed.make === found.make && confirmed.model === found.model) for (const k of ["make", "model", "firmware", "kind"] as const) delete confirmed[k];
    }
  }
  if (!device) throw new UserError("That device is not on this mailbox's list. Add it with its make and model first.");
  if (action !== "done" && (s.status === "in_progress" || s.status === "verified_clear")) throw new UserError("The whole mailbox is already marked as fixed and is being checked.");
  if (action !== "remove") device.done_day = action === "done" ? new Date(clock.now()).toISOString().slice(0, 10) : null;
  const next: ConfirmedFacts = { ...confirmed, devices: action === "remove" ? devices.filter((d) => d !== device) : devices };
  run("UPDATE senders SET confirmed_json = ?, updated_at = ? WHERE id = ?", JSON.stringify(next), clock.now(), s.id);
  audit(account.id, userId, { done: "device.moved", undo: "device.not_moved", remove: "device.removed" }[action], { tenantId: s.tenant_id, targetType: "sender", targetId: s.id, detail: { make: device.make, model: device.model } });
  await reanalyse(account, s.tenant_id, "agent");
}
export const deviceKey = (d: SenderResult["devices"][number]) => d.device_id ?? `${d.hypothesis.make ?? ""}|${d.hypothesis.model ?? ""}`;

// ---------- exemptions ----------

export interface ExemptionView {
  sender_id: string;
  address: string;
  rank: number;
  reason: string;
  included: boolean;
  excluded_reason: string | null;
  owner_name: string | null;
  target_end_date: string | null;
}
export async function exemptionView(account: Account, tenant: TenantRow): Promise<{ status: string; submitted_at: number | null; items: ExemptionView[] }> {
  const a = await tenantAnalysis(account, tenant);
  const dl = deadlines();
  const ids = new Map(listSenders(account.id, tenant.id).map((s) => [s.address, s.id]));
  const edits = new Map(all<{ sender_id: string; owner_name: string | null; target_end_date: string | null; excluded: number }>("SELECT * FROM exemption_items WHERE tenant_id = ?", tenant.id).map((e) => [e.sender_id, e]));
  const list = one<{ status: string; submitted_at: number | null }>("SELECT status, submitted_at FROM exemption_lists WHERE tenant_id = ?", tenant.id);
  let kept = 0;
  const items = a.exemptions.map((e) => {
    const id = ids.get(e.address)!;
    const edit = edits.get(id);
    // The cap is enforced here as well as in the form: a 51st mailbox can never be included.
    const included = !edit?.excluded && kept < dl.exemption_cap;
    if (included) kept++;
    return { sender_id: id, address: e.address, rank: e.rank, reason: e.reason, included, excluded_reason: edit?.excluded ? "Removed from the list by a technician." : included ? null : `Microsoft allows ${dl.exemption_cap} exempt mailboxes per tenant and ${dl.exemption_cap} senders rank above this one.`, owner_name: edit?.owner_name ?? null, target_end_date: edit?.target_end_date ?? dl.exemption_end };
  });
  return { status: list?.status ?? "draft", submitted_at: list?.submitted_at ?? null, items };
}

export function saveExemptionItem(account: Account, userId: string, tenantId: string, senderId: string, edit: { owner_name: string; target_end_date: string; excluded: boolean }) {
  if (!getTenant(account.id, tenantId) || !getSender(account.id, senderId)) throw new UserError("That sender was not found.");
  const dl = deadlines();
  const end = /^\d{4}-\d{2}-\d{2}$/.test(edit.target_end_date) && edit.target_end_date <= dl.exemption_end ? edit.target_end_date : dl.exemption_end;
  run(
    "INSERT INTO exemption_items (tenant_id, sender_id, account_id, owner_name, target_end_date, excluded) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, sender_id) DO UPDATE SET owner_name = excluded.owner_name, target_end_date = excluded.target_end_date, excluded = excluded.excluded",
    tenantId,
    senderId,
    account.id,
    edit.owner_name.trim().slice(0, 80) || null,
    end,
    edit.excluded ? 1 : 0,
  );
  audit(account.id, userId, "exemption.edited", { tenantId, targetType: "sender", targetId: senderId, detail: { owner: edit.owner_name.trim().slice(0, 80), end, excluded: edit.excluded } });
}

/** Records that a person ran Microsoft's diagnostic. SenderSwitch never runs it. */
export async function markExemptionsSubmitted(account: Account, userId: string, tenant: TenantRow) {
  const view = await exemptionView(account, tenant);
  const included = view.items.filter((i) => i.included);
  tx(() => {
    run("INSERT INTO exemption_lists (tenant_id, account_id, status, submitted_by, submitted_at) VALUES (?, ?, 'submitted', ?, ?) ON CONFLICT(tenant_id) DO UPDATE SET status = 'submitted', submitted_by = excluded.submitted_by, submitted_at = excluded.submitted_at", tenant.id, account.id, userId, clock.now());
    for (const i of included) run("UPDATE senders SET status = 'exempted', updated_at = ? WHERE id = ? AND status IN ('found','planned','needs_review')", clock.now(), i.sender_id);
    audit(account.id, userId, "exemption.submitted", { tenantId: tenant.id, detail: { mailboxes: included.length } });
  });
}

// ---------- share links ----------

export function createShareLink(account: Account, userId: string, tenantId: string, redacted: boolean): string {
  if (!getTenant(account.id, tenantId)) throw new UserError("That client was not found.");
  const token = randomToken(24);
  run("INSERT INTO share_links (id, account_id, tenant_id, token_hash, redacted, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", uuid(), account.id, tenantId, tokenHash(token), redacted ? 1 : 0, clock.now() + 30 * DAY, clock.now());
  audit(account.id, userId, "share_link.created", { tenantId, detail: { redacted } });
  return `${config.appUrl}/share/${token}`;
}
export function shareByToken(token: string): { tenant: TenantRow; account: Account; redacted: boolean } | null {
  if (!token || token.length > 80) return null;
  const l = one<{ id: string; account_id: string; tenant_id: string; redacted: number; expires_at: number; revoked_at: number | null }>("SELECT * FROM share_links WHERE token_hash = ?", tokenHash(token));
  if (!l || l.revoked_at || l.expires_at < clock.now()) return null;
  const tenant = getTenant(l.account_id, l.tenant_id);
  const account = one<Account>("SELECT * FROM accounts WHERE id = ?", l.account_id);
  if (!tenant || !account) return null;
  run("UPDATE share_links SET views = views + 1 WHERE id = ?", l.id);
  return { tenant, account, redacted: !!l.redacted };
}
export function revokeShareLinks(account: Account, userId: string, tenantId: string) {
  run("UPDATE share_links SET revoked_at = ? WHERE account_id = ? AND tenant_id = ? AND revoked_at IS NULL", clock.now(), account.id, tenantId);
  audit(account.id, userId, "share_link.revoked", { tenantId });
}
