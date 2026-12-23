/**
 * The rules matcher (no LLM) and the deterministic confidence scorer.
 * A matcher, rules or LLM, proposes hypotheses and cites evidence ids. Only the scorer sets the band,
 * and it strips any make or model the cited evidence does not support.
 */
import type { SenderFacts } from "./evidence.ts";
import { catalogIdFor } from "./tokens.ts";
import type { Band, DeviceKind, Evidence, Hypothesis, PriorSender, ProposedHypothesis, SharedMailbox } from "./types.ts";

const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
const within = (claim: string, support: string) => {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return n(support).includes(n(claim)) || n(claim).includes(n(support));
};

const ROLE: Record<DeviceKind, string> = {
  mfp: "scan to email",
  scanner: "scan to email",
  app: "application email",
  script: "scheduled job or script",
  nas: "storage alerts",
  backup: "backup job reports",
  other: "unknown sender",
};

export function ruleHypotheses(facts: SenderFacts, evidence: Evidence[], prior: PriorSender | null): ProposedHypothesis[] {
  const out: ProposedHypothesis[] = [];
  const ipId = evidence.find((e) => e.kind === "ip_site")?.id;
  const timingId = evidence.find((e) => e.kind === "timing")?.id;
  // Every hypothesis must cite something. The mailbox-name item always exists, so it is the fallback.
  const nameId = evidence.find((e) => e.kind === "mailbox_name")?.id;
  const support = (...ids: (string | undefined)[]) => {
    const got = ids.filter((x): x is string => !!x);
    return got.length ? got : nameId ? [nameId] : [];
  };
  const site = facts.ips.length === 1 ? ` at the site using ${facts.ips[0]}` : "";

  // Devices a person recorded one by one. Two identical machines are two entries.
  const recorded = (facts.confirmed?.devices ?? []).flatMap((d): ProposedHypothesis[] => {
    const id = evidence.find((e) => e.kind === "human_confirmed" && e.value.device_id === d.id)?.id;
    return id ? [{ kind: d.kind ?? "mfp", make: d.make, model_family: null, model: d.model, role: ROLE[d.kind ?? "mfp"], cited_evidence_ids: [id], missing_facts: [] }] : [];
  });
  out.push(...recorded);

  const confirmedId = evidence.find((e) => e.kind === "human_confirmed" && !e.value.device_id)?.id;
  const c = facts.confirmed;
  if (c && (c.make || c.model) && confirmedId) {
    out.push({
      kind: c.kind ?? "mfp",
      make: c.make ?? null,
      model_family: null,
      model: c.model ?? null,
      role: ROLE[c.kind ?? "mfp"],
      cited_evidence_ids: support(confirmedId, ipId),
      missing_facts: c.model ? [] : [`What model is the ${c.make} device${site}? The model is usually on a label on the front or back.`],
    });
  }

  const strong = facts.tokens.filter((t) => t.token.level === "model" || t.token.level === "app");
  for (const t of strong) {
    if (out.some((h) => same(h.make, t.token.make) && (!h.model || !t.token.model || within(h.model, t.token.model)))) continue;
    out.push({
      kind: t.token.kind,
      make: t.token.make,
      model_family: t.token.family,
      model: t.token.model,
      role: ROLE[t.token.kind],
      cited_evidence_ids: support(t.evidenceId, ipId, t.token.level === "app" ? timingId : undefined),
      missing_facts: t.token.level === "model" ? [`What firmware version is the ${t.token.make} ${t.token.model} running? It is on the device's status or configuration page.`] : [],
    });
  }
  if (!out.length) {
    const make = facts.tokens.find((t) => t.token.level === "make");
    const generic = facts.tokens.find((t) => t.token.level === "generic");
    if (make) {
      out.push({
        kind: "mfp",
        make: make.token.make,
        model_family: null,
        model: null,
        role: ROLE.mfp,
        cited_evidence_ids: support(make.evidenceId, ipId),
        missing_facts: [`What model is the ${make.token.make} copier or scanner${site}? The model is usually on a label on the front or back.`],
      });
    } else if (generic) {
      out.push({
        kind: "mfp",
        make: null,
        model_family: null,
        model: null,
        role: ROLE.mfp,
        cited_evidence_ids: support(generic.evidenceId, ipId),
        missing_facts: [`What make and model is the copier or scanner${site}?`],
      });
    } else if (facts.timing === "fixed_interval" || facts.timing === "nightly" || facts.scriptHint) {
      out.push({
        kind: "script",
        make: null,
        model_family: null,
        model: null,
        role: ROLE.script,
        cited_evidence_ids: support(timingId, ipId, evidence.find((e) => e.kind === "subject_token")?.id),
        missing_facts: ["Which server or program sends these automatic emails, and who looks after it?"],
      });
    } else {
      out.push({
        kind: "other",
        make: null,
        model_family: null,
        model: null,
        role: ROLE.other,
        cited_evidence_ids: support(ipId, timingId),
        missing_facts: [`What sends email from this mailbox${site}: a copier, a program, or something else?`],
      });
    }
  }

  // Drop anything a follow-up check already disproved. If that leaves nothing, say what that implies.
  const rejected = prior?.rejected ?? [];
  const live = out.filter((h) => recorded.includes(h) || !rejected.some((r) => r.kind === h.kind && same(r.make ?? "-", h.make ?? "-") && same(r.model ?? "-", h.model ?? "-")));
  if (rejected.length && !live.length) {
    const rejId = evidence.find((e) => e.kind === "rejected_hypothesis")?.id;
    live.push({
      kind: "other",
      make: null,
      model_family: null,
      model: null,
      role: "a second sender using the same mailbox",
      cited_evidence_ids: support(rejId, ipId),
      missing_facts: ["Is anything else set up with this mailbox's password, such as a second copier, an old PC or a program?"],
    });
  }
  return live.slice(0, Math.max(3, recorded.length + 3));
}

/** Decides from the evidence and a person's answers whether several devices send from one mailbox. */
export function sharing(facts: SenderFacts, devices: { hypothesis: Hypothesis; done_day: string | null }[], namedApart: boolean): SharedMailbox {
  const count = facts.confirmed?.device_count ?? null;
  const known = devices.filter((d) => d.hypothesis.make || d.hypothesis.model).length;
  const done = devices.filter((d) => d.done_day).length;
  const recorded = facts.confirmed?.devices?.length ?? 0;
  const total = count === null ? null : Math.max(count, known);
  const out = (state: SharedMailbox["state"], reason: string): SharedMailbox => ({ state, reason, total, known, done, all_done: total !== null && known >= total && done >= total });
  if ((count ?? 0) > 1) return out("yes", `A person confirmed that ${total} devices send from this mailbox.`);
  if (recorded > 1) return out("yes", `A person recorded ${recorded} devices on this mailbox.`);
  if (namedApart) return out("yes", `The evidence names ${known} different devices on this mailbox.`);
  if (count === 1) return out("no", "");
  const kind = devices[0]?.hypothesis.kind;
  if (kind !== "mfp" && kind !== "scanner") return out("no", "");
  if (facts.namedMessages && facts.unnamedMessages) return out("possible", "Some subject lines name a device and others do not, so a second device may be using this mailbox.");
  if (facts.ips.length > 1) return out("possible", "Sends come from more than one IP address, so more than one device or site may be using this mailbox.");
  if (facts.genericName) return out("possible", "The address describes a job, not one machine, so several devices may be using it. Identical models look the same in this data.");
  return out("no", "");
}

/** The question that settles a shared mailbox, or null when nothing is left to ask. */
export function sharingQuestion(s: SharedMailbox, address: string): string | null {
  if (s.state === "no") return null;
  if (s.total === null) return `How many devices or programs send email as ${address}? Count every copier, scanner and program set up with that address.`;
  const left = s.total - s.known;
  return left > 0 ? `What ${left === 1 ? "is the make and model of the other device that sends" : `are the makes and models of the other ${left} devices that send`} as ${address}?` : null;
}

/**
 * Scores one proposed hypothesis. Returns null if it cites evidence that does not exist.
 * High: a person confirmed the model, or a model token in a subject plus one consistent source IP.
 * Medium: a make (or a model without IP data) plus one consistent IP, or an app name plus machine-like timing or one consistent IP.
 * Low: everything else.
 */
export function scoreHypothesis(p: ProposedHypothesis, evidence: Evidence[], facts: SenderFacts, source: "rules" | "llm", rank: number): Hypothesis | null {
  const byId = new Map(evidence.map((e) => [e.id, e]));
  if (!p.cited_evidence_ids.length || p.cited_evidence_ids.some((id) => !byId.has(id))) return null;
  const cited = p.cited_evidence_ids.map((id) => byId.get(id)!);
  const tokenEv = cited.filter((e) => e.kind === "subject_token" || e.kind === "attachment_token" || e.kind === "mailbox_name");
  const confirmed = cited.find((e) => e.kind === "human_confirmed");

  // Strip claims the cited evidence does not support.
  const makeSupported = !!p.make && (tokenEv.some((e) => same(e.value.make as string, p.make)) || same(confirmed?.value.make as string, p.make));
  const make = makeSupported ? p.make : null;
  const modelFromToken = tokenEv.find((e) => e.value.level === "model" && same(e.value.make as string, make) && !!p.model && within(p.model, String(e.value.model)));
  const modelFromPerson = !!p.model && !!confirmed?.value.model && within(p.model, String(confirmed.value.model));
  const model = make && (modelFromToken || modelFromPerson) ? p.model : null;
  const appToken = tokenEv.find((e) => e.value.level === "app" && same(e.value.make as string, make));

  const tokenIps = facts.tokens.find((t) => t.evidenceId === modelFromToken?.id)?.ips ?? [];
  const oneIp = tokenIps.length === 1 || (tokenIps.length === 0 && facts.singleIp);
  const machineTiming = facts.timing === "fixed_interval" || facts.timing === "nightly";

  let confidence: Band = "low";
  let reason = "No make or model is supported by the evidence yet.";
  if (model && modelFromPerson) {
    confidence = "high";
    reason = "A person confirmed the make and model.";
  } else if (model && modelFromToken?.kind !== "mailbox_name" && oneIp) {
    confidence = "high";
    reason = "The model appears in the subject lines and every send comes from one IP address.";
  } else if (model) {
    confidence = "medium";
    reason = modelFromToken?.kind === "mailbox_name" ? "The model comes from the mailbox name only." : "The model appears in the subject lines, but there is no single source IP address to tie it to one device.";
  } else if (make && appToken && machineTiming) {
    confidence = "medium";
    reason = "The application is named and the timing looks like a program, not a person.";
  } else if (make && appToken && appToken.kind !== "mailbox_name" && facts.singleIp) {
    confidence = "medium";
    reason = "The application names itself in the subject lines and every send comes from one IP address.";
  } else if (make && !appToken && facts.singleIp) {
    confidence = "medium";
    reason = "The make is known and every send comes from one IP address, but the model is not known.";
  } else if (p.kind === "script") {
    reason = machineTiming ? "The timing shows a program, not a person at a device, but nothing names the program." : "The subjects look machine-written, but nothing names the program.";
  } else if (make) {
    reason = appToken ? "The application is named, but the timing does not clearly show a program." : "Only the make is known, with no single source IP address.";
  }

  const fromToken = model && modelFromToken ? (modelFromToken.value.catalogId as string | null) : appToken ? (appToken.value.catalogId as string | null) : null;
  const catalog_id = fromToken ?? catalogIdFor(make, model);
  return {
    kind: p.kind,
    make,
    model_family: make ? p.model_family : null,
    model,
    role: p.role,
    cited_evidence_ids: p.cited_evidence_ids,
    missing_facts: p.missing_facts.filter((s) => typeof s === "string" && s.trim()).slice(0, 3),
    rank,
    confidence,
    catalog_id,
    source,
    confidence_reason: reason,
  };
}
