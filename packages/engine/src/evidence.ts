/** Deterministic evidence extraction: tokens, sites, recipients and timing for one sender. */
import { extractTokens, looksLikeScript, subjectTemplate } from "./tokens.ts";
import type { BundleMailbox, ConfirmedFacts, DailyObservation, DeviceToken, Evidence, PriorSender, SignInRow, SmtpAuthRow, StaticIp, TimingProfile, TraceRow } from "./types.ts";

export const norm = (a: string) => a.trim().toLowerCase();
const day = (iso: string) => iso.slice(0, 10);
const domainOf = (a: string) => norm(a).split("@")[1] ?? "";

/** SMTP replies and Entra messages that mean "Basic auth was refused". */
const FAIL_CODE = /\b(535 5\.7\.139|535 5\.7\.3|550 5\.7\.30)\b/;
const FAIL_TEXT = /basic auth(?:entication)? (?:is )?(?:disabled|not supported|blocked)/i;
export function failCode(error: string | null | undefined): string | null {
  if (!error) return null;
  const m = FAIL_CODE.exec(error);
  if (m) return m[1]!;
  return FAIL_TEXT.test(error) ? "basic-auth-refused" : null;
}

export interface SenderRows {
  address: string;
  mailbox: BundleMailbox | null;
  auth: SmtpAuthRow[];
  signIns: SignInRow[];
  trace: TraceRow[];
}

export function observations(rows: SenderRows): DailyObservation[] {
  const byDay = new Map<string, DailyObservation>();
  const get = (d: string) => {
    let o = byDay.get(d);
    if (!o) byDay.set(d, (o = { day: d, basic: 0, oauth: 0, failures: 0, fail_codes: [], ips: [], window_days: 1 }));
    return o;
  };
  for (const r of rows.auth) {
    const o = get(r.day);
    o.window_days = Math.max(o.window_days, r.window_days ?? 1);
    if (r.auth === "basic") o.basic += r.count;
    else o.oauth += r.count;
  }
  // Sign-ins only add to the count on days the report did not cover, so nothing is counted twice.
  const reportDays = new Set(rows.auth.map((r) => r.day));
  for (const s of rows.signIns) {
    const o = get(day(s.time));
    if (s.ip && !o.ips.includes(s.ip)) o.ips.push(s.ip);
    const code = s.success ? null : failCode(s.error);
    if (code) {
      o.failures += 1;
      if (!o.fail_codes.includes(code)) o.fail_codes.push(code);
    } else if (s.success && !reportDays.has(o.day)) {
      if (s.basic) o.basic += 1;
      else o.oauth += 1;
    }
  }
  for (const t of rows.trace) {
    if (!t.from_ip) continue;
    const o = get(day(t.time));
    if (!o.ips.includes(t.from_ip)) o.ips.push(t.from_ip);
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

export interface SenderFacts {
  tokens: { token: DeviceToken; source: "subject" | "mailbox_name"; evidenceId: string; ips: string[] }[];
  ips: string[];
  singleIp: boolean;
  staticIp: StaticIp;
  /** null when there is no recipient data at all. */
  externalRecipients: boolean | null;
  timing: TimingProfile;
  scriptHint: boolean;
  confirmed: ConfirmedFacts | null;
  /** Traced messages whose subject names a device model, and those whose subject names nothing. */
  namedMessages: number;
  unnamedMessages: number;
  /** The address describes a job, not one machine ("scanner@", "copier@"). */
  genericName: boolean;
}

/** Whole local parts that say what a machine does. A numbered or located name ("copier2") is not generic. */
const GENERIC_NAME = /^(?:scans?|scanners?|scanning|scan[-_.]?(?:to|2)[-_.]?e?-?mail|copiers?|photocopiers?|mfps?|mfds?|printers?|print|printing)$/i;

function timingProfile(times: number[]): { profile: TimingProfile; detail: string } {
  if (times.length < 4) return { profile: times.length ? "sparse" : "unknown", detail: `${times.length} dated sends` };
  const sorted = [...times].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i]! - sorted[i - 1]!);
  const med = [...gaps].sort((a, b) => a - b)[Math.floor(gaps.length / 2)]!;
  const regular = med > 0 ? gaps.filter((g) => Math.abs(g - med) <= Math.max(med * 0.1, 60_000)).length / gaps.length : 0;
  if (regular >= 0.7 && sorted.length >= 6) {
    const mins = Math.round(med / 60_000);
    if (med >= 20 * 3_600_000) return { profile: "nightly", detail: "one send about every 24 hours" };
    return { profile: "fixed_interval", detail: `sends every ${mins >= 120 ? `${Math.round(mins / 60)} hours` : `${mins} minutes`}` };
  }
  return { profile: "business_hours", detail: "irregular bursts, as when a person walks up to a device" };
}

/**
 * Builds the evidence list for one sender. Evidence ids are stable within a run ("ev1", "ev2", ...).
 * Confirmed facts and rejected hypotheses from earlier runs come first so they keep low, stable ids.
 */
export function buildEvidence(rows: SenderRows, acceptedDomains: string[], prior: PriorSender | null): { evidence: Evidence[]; facts: SenderFacts } {
  const evidence: Evidence[] = [];
  const add = (kind: Evidence["kind"], summary: string, value: Record<string, unknown>) => {
    const id = `ev${evidence.length + 1}`;
    evidence.push({ id, kind, summary, value });
    return id;
  };
  const confirmed = prior?.confirmed ?? null;
  if (confirmed) {
    const bits = [
      confirmed.device_count ? `${confirmed.device_count} ${confirmed.device_count === 1 ? "device sends" : "devices send"} from this mailbox` : null,
      confirmed.make || confirmed.model ? `device is ${[confirmed.make, confirmed.model].filter(Boolean).join(" ")}` : null,
      confirmed.firmware ? `firmware ${confirmed.firmware}` : null,
      confirmed.static_ip == null ? null : confirmed.static_ip ? "the site's IP address is fixed" : "the site's IP address is not fixed",
      confirmed.external_recipients == null ? null : confirmed.external_recipients ? "it emails people outside the company" : "it only emails people inside the company",
    ].filter(Boolean);
    if (bits.length || !confirmed.devices?.length) add("human_confirmed", `Confirmed by a person: ${bits.join("; ") || "no details given"}.`, { ...confirmed, devices: undefined });
    for (const d of confirmed.devices ?? []) {
      add("human_confirmed", `Recorded by a person: ${d.make} ${d.model}${d.firmware ? `, firmware ${d.firmware}` : ""}${d.done_day ? `, moved on ${d.done_day}` : ""}.`, { make: d.make, model: d.model, firmware: d.firmware ?? null, device_id: d.id });
    }
  }
  for (const r of prior?.rejected ?? []) {
    add("rejected_hypothesis", `Already tried and disproved: ${[r.make, r.model].filter(Boolean).join(" ") || r.kind}${r.route ? ` fixed by ${r.route}` : ""}. The sender kept using a password afterwards.`, { ...r });
  }

  // Subjects: count templates, keep the top few, pull tokens from the raw subject before redaction.
  const templates = new Map<string, { count: number; tokens: DeviceToken[]; ips: Set<string> }>();
  let scriptHint = false;
  for (const t of rows.trace) {
    const tpl = subjectTemplate(t.subject);
    let e = templates.get(tpl);
    if (!e) templates.set(tpl, (e = { count: 0, tokens: extractTokens(t.subject), ips: new Set() }));
    e.count++;
    if (t.from_ip) e.ips.add(t.from_ip);
    if (looksLikeScript(t.subject)) scriptHint = true;
  }
  let namedMessages = 0;
  let unnamedMessages = 0;
  for (const e of templates.values()) {
    if (e.tokens.some((t) => t.level === "model")) namedMessages += e.count;
    else if (!e.tokens.some((t) => t.level === "app")) unnamedMessages += e.count;
  }
  const tokens: SenderFacts["tokens"] = [];
  const seen = new Set<string>();
  for (const [tpl, e] of [...templates].sort((a, b) => b[1].count - a[1].count).slice(0, 6)) {
    for (const token of e.tokens) {
      const key = `${token.level}|${token.make}|${token.model}|${token.catalogId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const id = add("subject_token", `Subject line "${tpl}" (${e.count} messages) names ${describeToken(token)}.`, { template: tpl, count: e.count, ...token });
      tokens.push({ token, source: "subject", evidenceId: id, ips: [...e.ips] });
    }
  }
  if (templates.size && !tokens.length) {
    const top = [...templates].sort((a, b) => b[1].count - a[1].count)[0]!;
    add("subject_token", `Most common subject line is "${top[0]}" (${top[1].count} messages). It names no device or app.`, { template: top[0], count: top[1].count, level: "none" });
  }

  const nameText = [rows.address.split("@")[0], rows.mailbox?.display_name].filter(Boolean).join(" ");
  for (const token of extractTokens(nameText.replace(/[._-]+/g, " "))) {
    const key = `${token.level}|${token.make}|${token.model}|${token.catalogId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const id = add("mailbox_name", `The mailbox name "${nameText}" suggests ${describeToken(token)}.`, { name: nameText, ...token });
    tokens.push({ token, source: "mailbox_name", evidenceId: id, ips: [] });
  }
  if (!evidence.some((e) => e.kind === "mailbox_name")) add("mailbox_name", `The mailbox name "${nameText}" names no device or app.`, { name: nameText, level: "none" });
  if (looksLikeScript(nameText)) scriptHint = true;

  // Source IPs.
  const ipDays = new Map<string, Set<string>>();
  const note = (ip: string | null | undefined, iso: string) => {
    if (!ip) return;
    let s = ipDays.get(ip);
    if (!s) ipDays.set(ip, (s = new Set()));
    s.add(day(iso));
  };
  for (const s of rows.signIns) note(s.ip, s.time);
  for (const t of rows.trace) note(t.from_ip, t.time);
  const ips = [...ipDays.keys()];
  const allDays = [...new Set([...ipDays.values()].flatMap((s) => [...s]))].sort();
  const span = allDays.length > 1 ? (Date.parse(allDays.at(-1)!) - Date.parse(allDays[0]!)) / 86_400_000 : 0;
  let staticIp: StaticIp = "unknown";
  if (confirmed?.static_ip === true) staticIp = "confirmed";
  else if (confirmed?.static_ip === false) staticIp = "no";
  else if (ips.length > 1) staticIp = "unknown";
  else if (ips.length === 1 && span >= 14) staticIp = "likely";
  if (ips.length) {
    add(
      "ip_site",
      ips.length === 1
        ? `Every send came from one IP address, ${ips[0]}, ${Math.round(span) + 1 === 1 ? "all on one day" : `over ${Math.round(span) + 1} days`}. That suggests one site${staticIp === "likely" ? " with a fixed address, but nobody has confirmed it" : ""}.`
        : `Sends came from ${ips.length} IP addresses (${ips.slice(0, 4).join(", ")}${ips.length > 4 ? ", ..." : ""}). Either the address changes or more than one site uses this mailbox.`,
      { ips: ips.slice(0, 12), distinct: ips.length, span_days: Math.round(span) + 1, static_ip: staticIp },
    );
  }

  // Recipients: only the domain is ever kept.
  const accepted = new Set(acceptedDomains.map(norm));
  let internal = 0;
  let external = 0;
  const extDomains = new Map<string, number>();
  for (const t of rows.trace) {
    const d = domainOf(t.recipient);
    if (!d) continue;
    if (accepted.has(d)) internal++;
    else {
      external++;
      extDomains.set(d, (extDomains.get(d) ?? 0) + 1);
    }
  }
  let externalRecipients: boolean | null = internal + external > 0 ? external > 0 : null;
  if (internal + external > 0) {
    const top = [...extDomains].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([d]) => d);
    add(
      "recipients",
      external
        ? `${external} of ${internal + external} traced messages went outside the organisation (${top.join(", ")}).`
        : `All ${internal} traced messages went to the organisation's own domains.`,
      { internal, external, external_domains: top },
    );
  }
  // A person's answer beats the trace for "no external" only when the trace saw none.
  if (confirmed?.external_recipients === true) externalRecipients = true;
  else if (confirmed?.external_recipients === false && !external) externalRecipients = false;

  const times = [...rows.trace.map((t) => Date.parse(t.time)), ...rows.signIns.filter((s) => s.success).map((s) => Date.parse(s.time))].filter((n) => Number.isFinite(n));
  const timing = timingProfile(times);
  if (timing.profile !== "unknown") add("timing", `Timing: ${timing.detail}.`, { profile: timing.profile, samples: times.length });

  return { evidence, facts: { tokens, ips, singleIp: ips.length === 1, staticIp, externalRecipients, timing: timing.profile, scriptHint, confirmed, namedMessages, unnamedMessages, genericName: GENERIC_NAME.test(rows.address.split("@")[0] ?? "") } };
}

export function describeToken(t: DeviceToken): string {
  if (t.level === "model") return `the model ${t.make} ${t.model}`;
  if (t.level === "app") return t.family && t.make && !t.family.includes(t.make) ? `${t.make} ${t.family}` : `${t.family ?? t.make}`;
  if (t.level === "make") return `a ${t.make} device, without a model`;
  return "a scanner or copier, without a make or model";
}
