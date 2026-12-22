/** Fixture builders for the agent test cases in the build prompt (section 14). */
import type { Bundle, CatalogEntry, Deadlines, SignInRow, SmtpAuthRow, TraceRow } from "../packages/engine/src/index.ts";

export const NOW = "2027-01-10T08:00:00.000Z";
export const DEADLINES: Deadlines = { enforcement_start: "2027-01-25", exemption_end: "2027-03-31", exemption_cap: 50 };
const entry = (id: string, make: string, family: string, oauth_status: CatalogEntry["oauth_status"], min_version: string | null = null, kind: CatalogEntry["kind"] = "mfp"): CatalogEntry => ({ id, make, family, kind, oauth_status, min_version, notes: "", source_urls: ["https://example.test/doc"], verified_at: "2026-12-22" });
/** A catalog with fixed answers, so tests do not depend on the real, researched one. */
export const TEST_CATALOG: CatalogEntry[] = [
  entry("canon-imagerunner-advance", "Canon", "imageRUNNER ADVANCE", "firmware_dependent", "platform 3.13"),
  entry("ricoh-im", "Ricoh", "IM series", "yes"),
  entry("konica-bizhub-legacy", "Konica Minolta", "bizhub (pre i-Series)", "no"),
  entry("xerox-altalink", "Xerox", "AltaLink", "yes"),
  entry("hp-laserjet-enterprise", "HP", "LaserJet Enterprise", "yes"),
  entry("veeam", "Veeam", "Backup & Replication", "yes", "12.1", "backup"),
];

export const dayOffset = (n: number, from = NOW) => new Date(Date.parse(from) + n * 86_400_000).toISOString().slice(0, 10);
const IRREGULAR_HOURS = [1, 3.5, 4, 26, 27.2, 50, 75.5, 99, 100.3, 123, 170, 171.4, 195, 220.5];

export interface SenderSpec {
  address: string;
  displayName?: string;
  /** Daily Basic sends: for each of the last `days` days ending `endDaysAgo` days ago. */
  basic?: { days: number; perDay: number; endDaysAgo?: number };
  oauth?: { days: number; perDay: number; endDaysAgo?: number };
  /** Message trace rows. Times are irregular unless gapMinutes is set. */
  trace?: { subject: string; ip?: string; to?: string }[];
  gapMinutes?: number;
  signInIp?: string;
  failures?: { daysAgo: number; error: string }[];
}

export function makeBundle(senders: SenderSpec[], over: Partial<Bundle> = {}): Bundle {
  const now = over.generated_at ?? NOW;
  const smtp_auth: SmtpAuthRow[] = [];
  const trace: TraceRow[] = [];
  const sign_ins: SignInRow[] = [];
  for (const s of senders) {
    for (const [auth, spec] of [["basic", s.basic], ["oauth", s.oauth]] as const) {
      if (!spec) continue;
      for (let i = 0; i < spec.days; i++) smtp_auth.push({ sender: s.address, day: dayOffset(-(spec.endDaysAgo ?? 0) - i, now), auth, count: spec.perDay });
    }
    const rows = s.trace ?? [];
    const n = rows.length ? Math.max(rows.length, s.gapMinutes ? 12 : 10) : 0;
    for (let i = 0; i < n; i++) {
      const r = rows[i % rows.length]!;
      const ms = s.gapMinutes ? i * s.gapMinutes * 60_000 : IRREGULAR_HOURS[i % IRREGULAR_HOURS.length]! * 3_600_000 + Math.floor(i / IRREGULAR_HOURS.length) * 14 * 86_400_000;
      trace.push({ sender: s.address, time: new Date(Date.parse(now) - ms - 3_600_000).toISOString(), recipient: r.to ?? "staff@contoso.com", subject: r.subject, status: "Delivered", from_ip: r.ip ?? null });
    }
    if (s.signInIp) for (const d of [1, 9, 20, 33]) sign_ins.push({ sender: s.address, time: `${dayOffset(-d, now)}T10:00:00Z`, ip: s.signInIp, basic: true, success: true });
    for (const f of s.failures ?? []) sign_ins.push({ sender: s.address, time: `${dayOffset(-f.daysAgo, now)}T09:00:00Z`, ip: s.signInIp ?? null, basic: true, success: false, error: f.error });
  }
  return {
    schema_version: 1,
    generated_at: now,
    tenant: { id: "t-1", name: "Contoso Dental", accepted_domains: ["contoso.com"] },
    sources: { transport: { status: "ok" }, mailboxes: { status: "ok" }, smtp_auth_report: { status: "ok" }, sign_ins: { status: "ok" }, message_trace: { status: "ok" } },
    transport: { smtp_client_auth_disabled: false },
    mailboxes: senders.map((s) => ({ address: s.address, display_name: s.displayName ?? null, smtp_client_auth_disabled: null })),
    smtp_auth,
    sign_ins,
    trace,
    ...over,
  };
}

const IP = "203.0.113.14";
export const CASES = {
  canon: { address: "scanner@contoso.com", basic: { days: 40, perDay: 10 }, trace: [{ subject: "Scanned from Canon iR-ADV C5535", ip: IP }, { subject: "Scanned from Canon iR-ADV C5535", ip: IP, to: "client@fabrikam.com" }] },
  frontdesk: { address: "frontdesk@contoso.com", basic: { days: 40, perDay: 4 }, trace: [{ subject: "Scan", ip: IP }] },
  konica: { address: "copier@contoso.com", basic: { days: 80, perDay: 6 }, signInIp: IP, trace: [{ subject: "Message from KM_C364e", ip: IP, to: "lab@fabrikam.com" }, { subject: "Message from KM_C364e", ip: IP }] },
  konicaInternal: { address: "copier2@contoso.com", basic: { days: 40, perDay: 6 }, trace: [{ subject: "Message from KM_C364e", ip: IP }] },
  script: { address: "alerts@contoso.com", basic: { days: 40, perDay: 96 }, gapMinutes: 15, trace: [{ subject: "Job 48211 completed", ip: "20.50.60.70" }] },
  twoDevices: { address: "scan@contoso.com", basic: { days: 40, perDay: 12 }, trace: [{ subject: "Scanned from a Xerox AltaLink C8055", ip: "198.51.100.7" }, { subject: "HP LaserJet Enterprise MFP M632 scan to email", ip: "198.51.100.99" }] },
  quiet: { address: "oldfax@contoso.com", basic: { days: 6, perDay: 3, endDaysAgo: 60 } },
  modern: { address: "newscan@contoso.com", oauth: { days: 30, perDay: 5 } },
} satisfies Record<string, SenderSpec>;
