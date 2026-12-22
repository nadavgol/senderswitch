/**
 * Input parsing: the JSON bundle from Get-SenderSwitchBundle.ps1, and the raw CSV exported from the
 * Exchange admin center's "SMTP AUTH clients" report. Microsoft does not document the CSV's column
 * names, so columns are found by meaning, not by exact header. See docs/VERIFIED.md.
 */
import { isIP } from "node:net";
import { subjectTemplate } from "./tokens.ts";
import type { Bundle, SmtpAuthRow } from "./types.ts";

export class ParseError extends Error {}

/**
 * Mailbox addresses end up inside commands a technician copies from the runbook, so only a strict,
 * anchored shape is accepted: no whitespace, quotes other than an apostrophe, or shell punctuation.
 */
const ADDRESS = /^[a-z0-9!#%&'*+/=?^_~-]+(?:\.[a-z0-9!#%&'*+/=?^_~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const validAddress = (a: string) => a.length <= 320 && (a.split("@")[0]?.length ?? 99) <= 64 && ADDRESS.test(a);
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** An IP address exactly as given, or null. Anything else could carry text into connector and SPF steps. */
export const cleanIp = (v: string): string | null => (isIP(v.trim()) ? v.trim().toLowerCase() : null);

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim())) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim())) rows.push(row);
  return rows;
}

const BASIC = /basic|tlsauthlogin|auth\s?login|plain/i;
const MODERN = /modern|xoauth2|oauth/i;

/**
 * Converts the report CSV to SMTP AUTH rows. The export is a total per sender for the chosen period,
 * so each row is recorded as a period total ending on `endDay`.
 */
export function smtpAuthCsvToRows(text: string, endDay: string, periodDays: number): SmtpAuthRow[] {
  const rows = parseCsv(text);
  const header = rows[0]?.map((h) => h.trim().toLowerCase()) ?? [];
  const find = (...res: RegExp[]) => header.findIndex((h) => res.some((re) => re.test(h)));
  const iSender = find(/sender/, /^user/, /address/, /mailbox/);
  const iAuth = find(/auth/, /protocol/);
  const iCount = find(/messages?\s*sent/, /message\s*count/, /^count$/, /messages?/);
  const iDate = find(/^date$/, /^day$/);
  if (iSender === -1 || iCount === -1) {
    throw new ParseError(`This does not look like the SMTP AUTH clients report. It needs a sender column and a message count column. Found: ${header.join(", ") || "no header row"}.`);
  }
  const out: SmtpAuthRow[] = [];
  for (const r of rows.slice(1)) {
    const sender = (r[iSender] ?? "").trim().toLowerCase();
    const count = Number((r[iCount] ?? "").replace(/[^\d.]/g, ""));
    if (!validAddress(sender) || !Number.isFinite(count) || count <= 0) continue;
    const authText = iAuth === -1 ? "" : (r[iAuth] ?? "");
    // An unlabelled row is treated as Basic: it is safer to check a sender that is fine than to miss one.
    const auth: SmtpAuthRow["auth"] = MODERN.test(authText) && !BASIC.test(authText) ? "oauth" : "basic";
    const dated = iDate === -1 ? null : /^\d{4}-\d{2}-\d{2}/.exec((r[iDate] ?? "").trim())?.[0];
    out.push(dated ? { sender, day: dated, auth, count } : { sender, day: endDay, auth, count, window_days: periodDays });
  }
  if (!out.length) throw new ParseError("The file has the right columns but no rows with a sender and a message count.");
  return out;
}

export function csvToBundle(text: string, opts: { tenantName: string; acceptedDomains?: string[]; now: string; periodDays: number }): Bundle {
  const smtp_auth = smtpAuthCsvToRows(text, opts.now.slice(0, 10), opts.periodDays);
  const given = (opts.acceptedDomains ?? []).map((d) => d.trim().toLowerCase()).filter((d) => DOMAIN.test(d));
  const domains = given.length ? given : [...new Set(smtp_auth.map((r) => r.sender.split("@")[1]!).filter(Boolean))];
  return {
    schema_version: 1,
    generated_at: opts.now,
    tenant: { id: null, name: opts.tenantName, accepted_domains: domains },
    sources: {
      smtp_auth_report: { status: "ok" },
      transport: { status: "skipped", reason: "report CSV only" },
      mailboxes: { status: "skipped", reason: "report CSV only" },
      sign_ins: { status: "skipped", reason: "report CSV only" },
      message_trace: { status: "skipped", reason: "report CSV only" },
    },
    transport: null,
    mailboxes: [],
    smtp_auth,
    sign_ins: [],
    trace: [],
  };
}

const str = (v: unknown, max = 400) => (typeof v === "string" ? v.slice(0, max) : "");
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? (v.filter((x) => x && typeof x === "object") as Record<string, unknown>[]) : []);

/** Validates and normalises an uploaded bundle. Unknown fields are dropped; nothing is trusted. */
export function parseBundle(json: string, limits = { rows: 200_000 }): Bundle {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(json.replace(/^\uFEFF/, "")) as Record<string, unknown>;
  } catch {
    throw new ParseError("The file is not valid JSON. Upload the bundle that Get-SenderSwitchBundle.ps1 wrote, or the report CSV.");
  }
  if (!raw || typeof raw !== "object" || raw.schema_version !== 1) throw new ParseError("This is not a SenderSwitch bundle (schema_version 1 expected).");
  const tenant = (raw.tenant ?? {}) as Record<string, unknown>;
  const generated = str(raw.generated_at, 40);
  if (!Number.isFinite(Date.parse(generated))) throw new ParseError("The bundle has no valid generated_at date.");
  const sources: Bundle["sources"] = {};
  for (const [k, v] of Object.entries((raw.sources ?? {}) as Record<string, Record<string, unknown>>)) {
    const status = str(v?.status, 10);
    if (status === "ok" || status === "skipped" || status === "failed") (sources as Record<string, unknown>)[k] = { status, reason: str(v?.reason, 200) || undefined };
  }
  const day = (v: unknown) => /^\d{4}-\d{2}-\d{2}/.exec(str(v, 40))?.[0] ?? "";
  const bundle: Bundle = {
    schema_version: 1,
    generated_at: new Date(generated).toISOString(),
    tenant: { id: str(tenant.id, 64) || null, name: str(tenant.name, 120) || "Unnamed tenant", accepted_domains: (Array.isArray(tenant.accepted_domains) ? tenant.accepted_domains : []).map((d) => str(d, 255).trim().toLowerCase()).filter((d) => DOMAIN.test(d)).slice(0, 500) },
    sources,
    transport: raw.transport && typeof raw.transport === "object" ? { smtp_client_auth_disabled: typeof (raw.transport as Record<string, unknown>).smtp_client_auth_disabled === "boolean" ? ((raw.transport as Record<string, unknown>).smtp_client_auth_disabled as boolean) : null } : null,
    mailboxes: arr(raw.mailboxes).slice(0, limits.rows).map((m) => ({ address: str(m.address, 320).toLowerCase(), display_name: str(m.display_name, 200) || null, type: str(m.type, 40) || null, smtp_client_auth_disabled: typeof m.smtp_client_auth_disabled === "boolean" ? m.smtp_client_auth_disabled : null })).filter((m) => validAddress(m.address)),
    smtp_auth: arr(raw.smtp_auth).slice(0, limits.rows).map((r) => ({ sender: str(r.sender, 320).toLowerCase(), day: day(r.day), auth: (str(r.auth, 10) === "oauth" ? "oauth" : "basic") as SmtpAuthRow["auth"], count: Math.max(0, Math.floor(Number(r.count) || 0)), ...(Number(r.window_days) > 1 ? { window_days: Math.min(180, Math.floor(Number(r.window_days))) } : {}) })).filter((r) => validAddress(r.sender) && r.day && r.count > 0),
    sign_ins: arr(raw.sign_ins).slice(0, limits.rows).map((s) => ({ sender: str(s.sender, 320).toLowerCase(), time: str(s.time, 40), ip: cleanIp(str(s.ip, 64)), basic: s.basic !== false, success: s.success !== false, error: str(s.error, 300) || null })).filter((s) => validAddress(s.sender) && Number.isFinite(Date.parse(s.time))),
    trace: arr(raw.trace).slice(0, limits.rows).map((t) => ({ sender: str(t.sender, 320).toLowerCase(), time: str(t.time, 40), recipient: str(t.recipient, 320).toLowerCase(), subject: str(t.subject, 300), status: str(t.status, 40) || null, from_ip: cleanIp(str(t.from_ip, 64)) })).filter((t) => validAddress(t.sender) && Number.isFinite(Date.parse(t.time))),
  };
  // The collection script cannot fetch the SMTP AUTH clients report (Microsoft offers no API for it),
  // so it passes the exported CSV through untouched and it is parsed here, by the same code as a direct upload.
  const csv = typeof raw.smtp_auth_report_csv === "string" ? raw.smtp_auth_report_csv.slice(0, 5_000_000) : "";
  if (csv.trim()) {
    const days = [7, 30, 90].includes(Number(raw.smtp_auth_report_days)) ? Number(raw.smtp_auth_report_days) : 90;
    bundle.smtp_auth.push(...smtpAuthCsvToRows(csv, bundle.generated_at.slice(0, 10), days).slice(0, limits.rows));
    bundle.sources.smtp_auth_report = { status: "ok" };
  }
  if (!bundle.smtp_auth.length && !bundle.sign_ins.length) throw new ParseError("The bundle has no SMTP AUTH data: no report rows and no sign-ins. Export the SMTP AUTH clients report and pass it to the script with -SmtpAuthReportCsv.");
  return bundle;
}

/**
 * Data minimisation, applied before anything is analysed or stored: subjects become templates (device
 * names kept, addresses and numbers removed) and recipients keep only their domain.
 */
export function minimise(b: Bundle): Bundle {
  return {
    ...b,
    trace: b.trace.map((t) => ({ ...t, subject: subjectTemplate(t.subject), recipient: `_@${t.recipient.split("@")[1] ?? "unknown"}` })),
    sign_ins: b.sign_ins.map((s) => ({ ...s, error: s.error ? s.error.replace(/[^\s<>@"']+@[^\s<>@"']+/g, "<email>").slice(0, 160) : null })),
  };
}
