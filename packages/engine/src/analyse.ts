/** The per-tenant pipeline: normalise, extract evidence, match, score, look up the catalog, decide, verify, rank exemptions. */
import { buildEvidence, norm, observations, type SenderRows } from "./evidence.ts";
import { decide, type Activity } from "./fix.ts";
import { ruleHypotheses, scoreHypothesis, sharing, sharingQuestion } from "./match.ts";
import { ROUTE_LABEL, writePlan } from "./runbook.ts";
import type {
  Bundle,
  CatalogEntry,
  Deadlines,
  DeviceResult,
  EngineAlert,
  ExemptionCandidate,
  Hypothesis,
  Matcher,
  PriorSender,
  SenderResult,
  SourceName,
  TenantAnalysis,
  VerificationOutcome,
} from "./types.ts";

const DAY = 86_400_000;
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

export interface AnalyseOptions {
  catalog: CatalogEntry[];
  deadlines: Deadlines;
  /** State from earlier runs, keyed by lower-cased sender address. */
  prior?: Map<string, PriorSender>;
  /** The LLM step. Omit it (or let `allowLlm` return false) to run on rules alone. */
  matcher?: Matcher;
  /** Called before each LLM call. Return false to skip it (spend cap, kill switch). */
  allowLlm?: () => boolean;
  /** Told about every LLM attempt so the caller can log it. */
  onLlm?: (e: { address: string; ok: boolean; error?: string }) => void;
}

const SOURCE_HELP: Record<SourceName, string> = {
  transport: "The tenant-wide SMTP AUTH setting was not collected, so enforcement status is unknown.",
  mailboxes: "Per-mailbox SMTP AUTH settings were not collected.",
  smtp_auth_report: "The 90-day SMTP AUTH clients report is missing. Export it from the Exchange admin center (Reports > Mail flow > SMTP AUTH clients) and upload the CSV.",
  sign_ins: "Sign-in logs were not available, so source IP addresses are missing and devices cannot be tied to a site.",
  message_trace: "Message trace was not available, so subject lines and recipients are missing. Device matches will be weaker and nothing can be said about outside recipients.",
  email_app_usage: "The email app usage report could not be used.",
};

function sourceNotes(bundle: Bundle): string[] {
  const notes: string[] = [];
  for (const name of Object.keys(SOURCE_HELP) as SourceName[]) {
    const s = bundle.sources[name];
    if (!s || s.status === "ok") continue;
    const reason = s.reason ? ` (${s.reason})` : "";
    if (name === "sign_ins" && /p1|premium|licen[cs]e/i.test(s.reason ?? "")) {
      notes.push(`Sign-in logs were skipped${reason}. The tenant has no Entra ID P1 or P2 licence, so source IP addresses come from message trace only.`);
    } else if (name === "email_app_usage" && /conceal/i.test(s.reason ?? "")) {
      notes.push(`The email app usage report hides user names${reason}. To show them: Microsoft 365 admin center > Settings > Org settings > Reports, and clear "Display concealed user, group, and site names in all reports". The other sources were used instead.`);
    } else {
      notes.push(`${SOURCE_HELP[name].replace(/\.$/, "")}${reason}.`.replace(/\.\./g, "."));
    }
  }
  return notes;
}

function isSeasonal(days: string[]): boolean {
  if (days.length < 2) return false;
  return days.every((d) => {
    const dom = Number(d.slice(8, 10));
    return dom >= 25 || dom <= 5;
  });
}

/**
 * The follow-up check on a fix a technician marked as applied.
 * `daily` says whether the data has day-by-day figures: without them, silence proves nothing until a
 * report covering only the days since the fix is uploaded.
 */
function verify(prior: PriorSender | null, obs: SenderResult["observations"], today: string, daily: boolean): SenderResult["verification"] {
  if (!prior?.applied_day || prior.status !== "in_progress") return null;
  const applied = prior.applied_day;
  // A period total only says something about the fix if the whole period falls after it was applied.
  const start = (o: { day: string; window_days: number }) => addDays(o.day, 1 - o.window_days);
  const after = obs.filter((o) => start(o) >= applied);
  const failures = obs.filter((o) => o.day >= applied && o.failures > 0);
  const lateBasic = after.filter((o) => o.basic > 0 && daysBetween(applied, start(o)) >= 3);
  const elapsed = daysBetween(applied, today);
  if (lateBasic.length) {
    const last = lateBasic.at(-1)!;
    return { outcome: "still_basic", detail: `Still sending with a password on ${last.day}, ${daysBetween(applied, last.day)} days after the fix was marked applied.` };
  }
  if (failures.length) {
    return { outcome: "failures", detail: `Sign-in failures (${[...new Set(failures.flatMap((o) => o.fail_codes))].join(", ")}) since the fix was marked applied. Mail from this sender is being rejected.` };
  }
  if (elapsed < 7) return { outcome: "pending", detail: `Marked applied on ${applied}. Checking again once 7 days of data are in.` };
  if (!after.length && !daily) {
    return { outcome: "pending", detail: `Marked applied on ${applied}. No report covering only the days since then has been uploaded. Export a 7-day SMTP AUTH clients report and upload it.` };
  }
  if (after.some((o) => o.basic > 0 && daysBetween(o.day, today) < 7)) return { outcome: "pending", detail: `A password send was seen in the first days after ${applied}. Checking again until 7 clean days have passed.` };
  if (after.some((o) => o.oauth > 0)) return { outcome: "clear", detail: `No password sends for ${elapsed} days and OAuth sends are arriving.` };
  if (elapsed >= 14) return { outcome: "clear", detail: `No password sends for ${elapsed} days. No OAuth sends were seen either, which is expected when mail now goes through a relay or the sender was switched off.` };
  return { outcome: "quiet", detail: `No password sends for ${elapsed} days, but no mail on the new route has been seen yet. Checking again until day 14.` };
}

export async function analyse(bundle: Bundle, opts: AnalyseOptions): Promise<TenantAnalysis> {
  const today = bundle.generated_at.slice(0, 10);
  const catalog = new Map(opts.catalog.map((e) => [e.id, e]));
  const accepted = bundle.tenant.accepted_domains.map(norm);
  const alerts: EngineAlert[] = [];

  // Group every row by sender.
  const rows = new Map<string, SenderRows>();
  const get = (address: string) => {
    const key = norm(address);
    let r = rows.get(key);
    if (!r) rows.set(key, (r = { address: key, mailbox: null, auth: [], signIns: [], trace: [] }));
    return r;
  };
  for (const r of bundle.smtp_auth) if (r.sender && r.count > 0) get(r.sender).auth.push({ ...r, day: r.day.slice(0, 10) });
  for (const s of bundle.sign_ins) if (s.sender) get(s.sender).signIns.push(s);
  for (const t of bundle.trace) if (t.sender && rows.has(norm(t.sender))) get(t.sender).trace.push(t);
  for (const m of bundle.mailboxes) {
    const r = rows.get(norm(m.address));
    if (r) r.mailbox = m;
  }

  const tenantDisabled = bundle.transport?.smtp_client_auth_disabled ?? null;
  const daily = bundle.sources.sign_ins?.status === "ok" || bundle.smtp_auth.some((r) => (r.window_days ?? 1) === 1);
  let sawRefusal = false;
  const senders: SenderResult[] = [];
  let alreadyOauth = 0;

  for (const r of [...rows.values()].sort((a, b) => a.address.localeCompare(b.address))) {
    const obs = observations(r);
    const basicTotal = obs.reduce((n, o) => n + o.basic, 0);
    const oauthTotal = obs.reduce((n, o) => n + o.oauth, 0);
    const failTotal = obs.reduce((n, o) => n + o.failures, 0);
    const prior = opts.prior?.get(r.address) ?? null;
    if (failTotal) sawRefusal = true;
    // A mailbox that only ever used OAuth is not a Basic sender. One being tracked stays in the list until it is cleared.
    if (basicTotal === 0 && failTotal === 0 && !prior) {
      if (oauthTotal > 0) alreadyOauth++;
      continue;
    }

    const basicDays = obs.filter((o) => o.basic > 0).map((o) => o.day);
    const lastBasic = basicDays.at(-1) ?? null;
    const cutoff = addDays(today, -30);
    const activity: Activity = {
      basic_total: basicTotal,
      basic_last_30d: obs.filter((o) => o.day > cutoff).reduce((n, o) => n + o.basic, 0),
      last_basic_day: lastBasic,
      days_since_last_basic: lastBasic ? daysBetween(lastBasic, today) : null,
      seasonal: isSeasonal(basicDays),
    };

    const verification = verify(prior, obs, today, daily);

    // Builds evidence, hypotheses and plans for one view of what is already known about the sender.
    const build = async (known: PriorSender | null, useLlm: boolean) => {
      const { evidence, facts } = buildEvidence(r, accepted, known);
      const proposed = ruleHypotheses(facts, evidence, known);
      let scored = proposed.map((p, i) => scoreHypothesis(p, evidence, facts, "rules", i + 1)).filter((h): h is Hypothesis => !!h);

      // Two different devices named in the evidence means two devices share the mailbox.
      const distinct = scored.filter((h) => h.make && h.confidence !== "low");
      const multi = distinct.length >= 2 && new Set(distinct.map((h) => `${h.make}|${h.model ?? ""}`)).size >= 2;

      let awaiting = false;
      let needsReview = false;
      const top = scored[0];
      const wantsLlm = useLlm && !multi && (!top || top.confidence !== "high") && activity.basic_last_30d > 0;
      if (wantsLlm && opts.matcher) {
        if (opts.allowLlm && !opts.allowLlm()) awaiting = true;
        else {
          let lastError = "";
          let fromLlm: Hypothesis[] = [];
          // One retry, with the reason the first answer was unusable.
          for (let attempt = 0; attempt < 2 && !fromLlm.length; attempt++) {
            if (attempt > 0 && opts.allowLlm && !opts.allowLlm()) break;
            try {
              const out = await opts.matcher({ address_label: r.address.split("@")[0] ?? "", evidence, rule_hypotheses: proposed, previous_error: lastError || undefined });
              fromLlm = out.slice(0, 3).map((p, i) => scoreHypothesis(p, evidence, facts, "llm", i + 1)).filter((h): h is Hypothesis => !!h);
              if (!fromLlm.length) lastError = "every hypothesis cited evidence ids that do not exist";
              opts.onLlm?.({ address: r.address, ok: fromLlm.length > 0, error: fromLlm.length ? undefined : lastError });
            } catch (e) {
              lastError = e instanceof Error ? e.message : String(e);
              opts.onLlm?.({ address: r.address, ok: false, error: lastError });
            }
          }
          if (fromLlm.length) {
            // The model may refine the rules' answer but can never lower what the rules already established.
            const order = { high: 3, medium: 2, low: 1 } as const;
            const best = fromLlm[0]!;
            if (!top || order[best.confidence] >= order[top.confidence]) scored = fromLlm;
          } else needsReview = true;
        }
      }

      const recorded = known?.confirmed?.devices ?? [];
      const recordedFor = (h: Hypothesis) => recorded.find((d) => evidence.some((e) => e.value.device_id === d.id && h.cited_evidence_ids.includes(e.id))) ?? null;
      const chosen = (multi || recorded.length > 1 ? distinct : scored.slice(0, 1)).map((h) => ({ h, device: recordedFor(h) }));
      const shared = sharing(facts, chosen.map((x) => ({ hypothesis: x.h, done_day: x.device?.done_day ?? null })), multi);
      const decided = chosen.map(({ h, device }) => {
        const entry = h.catalog_id ? (catalog.get(h.catalog_id) ?? null) : null;
        if (entry && !evidence.some((e) => e.kind === "catalog" && e.value.id === entry.id)) {
          evidence.push({
            id: `ev${evidence.length + 1}`,
            kind: "catalog",
            summary: `Catalog: ${entry.make} ${entry.family}, OAuth for sending email: ${entry.oauth_status.replace("_", " ")}${entry.min_version ? ` (from ${entry.min_version})` : ""}.${entry.verified_at ? "" : " Researched from the sources listed, not yet confirmed by a person."}`,
            value: { id: entry.id, oauth_status: entry.oauth_status, min_version: entry.min_version, source_urls: entry.source_urls, verified_at: entry.verified_at },
          });
        }
        return { h, device, entry, decision: decide(h, facts, entry, activity) };
      });
      const oauthToo = decided.some((d) => d.decision.route === "oauth");
      const devices: DeviceResult[] = decided.map(({ h, device, entry, decision }, i) => {
        // One device cannot be called certain while others may be hiding behind the same address.
        const capped: Hypothesis = shared.state === "possible" && h.confidence === "high" ? { ...h, confidence: "medium", confidence_reason: `${h.confidence_reason} Held at medium: ${shared.reason}` } : h;
        return {
          hypothesis: { ...capped, rank: i + 1 },
          plan: writePlan(capped, decision, entry, { address: r.address, facts, tenantName: bundle.tenant.name, acceptedDomains: accepted, deadlines: opts.deadlines, activity, shared, oauthToo }),
          device_id: device?.id ?? null,
          done_day: device?.done_day ?? null,
        };
      });
      return { evidence, devices, shared, awaiting, needsReview };
    };

    // A fix that did not take: record what was tried as disproved, then look again without it.
    let reopened: SenderResult["reopened"] = null;
    let known = prior;
    if (verification?.outcome === "still_basic" && prior) {
      const before = await build(prior, false);
      const tried = before.devices[0];
      if (tried && before.shared.state === "yes") {
        // Something on the list still uses the password, but the data cannot say which device.
        // Nothing is disproved: every device goes back to "not moved" to be checked again.
        reopened = { kind: tried.hypothesis.kind, make: null, model: null, route: null, shared: true };
        known = { ...prior, confirmed: prior.confirmed ? { ...prior.confirmed, devices: prior.confirmed.devices?.map((d) => ({ ...d, done_day: null })) } : null };
      } else if (tried) {
        reopened = { kind: tried.hypothesis.kind, make: tried.hypothesis.make, model: tried.hypothesis.model, route: tried.plan.route };
        known = { ...prior, rejected: [...prior.rejected, reopened] };
      }
    }
    const { evidence, devices, shared, awaiting, needsReview } = await build(known, true);

    const first = devices[0];
    const ask = first?.plan.route === "decommission" ? null : sharingQuestion(shared, r.address);
    const needsFact = ask ?? (first ? (first.plan.blocked_on[0] ?? (first.hypothesis.confidence !== "high" ? (first.hypothesis.missing_facts[0] ?? null) : null)) : "What sends email from this mailbox?");
    const burst = obs.filter((o) => o.failures > 0 && daysBetween(o.day, today) <= 2);
    if (burst.length) {
      alerts.push({ kind: "failure_burst", severity: "urgent", address: r.address, message: `${r.address} is being refused (${[...new Set(burst.flatMap((o) => o.fail_codes))].join(", ")}). Mail from it is not being delivered.` });
    }
    if (!prior && basicTotal > 0) alerts.push({ kind: "new_sender", severity: "info", address: r.address, message: `New password-based sender found: ${r.address}.` });
    if (verification?.outcome === "still_basic") alerts.push({ kind: "reopened", severity: "warning", address: r.address, message: `${r.address} was marked fixed but is still sending with a password. ${verification.detail}` });

    senders.push({
      address: r.address,
      display_name: r.mailbox?.display_name ?? null,
      basic_total: basicTotal,
      oauth_total: oauthTotal,
      basic_last_30d: activity.basic_last_30d,
      first_seen: obs[0]?.day ?? null,
      last_basic_day: lastBasic,
      observations: obs,
      evidence,
      devices,
      split_recommended: shared.state === "yes",
      shared,
      needs_fact: needsFact,
      awaiting_analysis: awaiting,
      needs_review: needsReview,
      smtp_auth_disabled: r.mailbox?.smtp_client_auth_disabled ?? null,
      verification,
      reopened,
    });
  }

  let enforcement: TenantAnalysis["enforcement"] = "unknown";
  if (sawRefusal) enforcement = "enforced";
  else if (bundle.sources.smtp_auth_report?.status === "ok" || bundle.sources.sign_ins?.status === "ok") enforcement = "not_yet";
  if (enforcement === "enforced") alerts.unshift({ kind: "enforcement_detected", severity: "urgent", address: null, message: `Microsoft is now refusing password-based SMTP sign-ins in this tenant.` });

  return {
    tenant: { id: bundle.tenant.id ?? null, name: bundle.tenant.name, accepted_domains: accepted },
    generated_at: bundle.generated_at,
    sources: bundle.sources,
    source_notes: sourceNotes(bundle),
    enforcement,
    tenant_auth_disabled: tenantDisabled,
    senders,
    already_oauth: alreadyOauth,
    exemptions: rankExemptions(senders, opts.deadlines, opts.prior),
    alerts,
  };
}

/**
 * Ranks the senders that will not be moved before enforcement. Order: hardest to move first, then
 * business impact (volume, outside recipients), then how sure the match is. The list is capped.
 */
export function rankExemptions(senders: SenderResult[], deadlines: Deadlines, prior?: Map<string, PriorSender>): ExemptionCandidate[] {
  const difficulty: Record<string, number> = { connector_relay: 3, third_party_relay: 3, graph: 3, hve: 2, oauth: 1 };
  const scored: ExemptionCandidate[] = [];
  for (const s of senders) {
    const status = prior?.get(s.address)?.status;
    if (status === "verified_clear" || status === "done") continue;
    // A shared mailbox is as hard to move as its hardest device.
    const effort = (x: DeviceResult) => (x.plan.route ? (difficulty[x.plan.route] ?? 2) : 4);
    const d = [...s.devices].sort((a, b) => effort(b) - effort(a))[0];
    if (!d || d.plan.route === "decommission" || s.basic_last_30d === 0) continue;
    const hard = effort(d);
    const external = d.plan.gates.external_recipients === true;
    const volume = Math.min(3, Math.log10(1 + s.basic_last_30d));
    const sure = d.hypothesis.confidence === "high" ? 0.5 : d.hypothesis.confidence === "medium" ? 0.25 : 0;
    const score = Math.round((hard * 10 + volume * 3 + (external ? 2 : 0) + sure) * 100) / 100;
    const why = [
      d.plan.route ? `planned fix: ${ROUTE_LABEL[d.plan.route]}` : `fix not chosen yet (needs: ${d.plan.blocked_on[0] ?? "more facts"})`,
      `${s.basic_last_30d} sends in the last 30 days`,
      external ? "emails outside recipients" : null,
    ].filter(Boolean);
    scored.push({ address: s.address, rank: 0, score, reason: why.join("; "), included: true, excluded_reason: null });
  }
  scored.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return scored.map((c, i) => ({
    ...c,
    rank: i + 1,
    included: i < deadlines.exemption_cap,
    excluded_reason: i < deadlines.exemption_cap ? null : `Microsoft allows ${deadlines.exemption_cap} exempt mailboxes per tenant and ${deadlines.exemption_cap} senders rank above this one.`,
  }));
}
