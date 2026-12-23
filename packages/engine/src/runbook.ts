/**
 * Turns a decision into steps a technician can follow, a plain-English note for the client, and the
 * per-tenant runbook. All wording here is templated: exact settings must not depend on a language model.
 * Microsoft-specific values live in MS so they can be corrected in one place. See docs/VERIFIED.md.
 */
import { isIP } from "node:net";
import type { SenderFacts } from "./evidence.ts";
import type { Activity, Decision } from "./fix.ts";
import type { CatalogEntry, Deadlines, ExemptionCandidate, FixPlan, Hypothesis, Route, SharedMailbox, TenantAnalysis } from "./types.ts";

export const MS = {
  smtpHost: "smtp.office365.com",
  smtpPort: 587,
  hveHost: "smtp.hve.mx.microsoft",
  hveHostLegacy: "smtp-hve.office365.com",
  hvePort: 587,
  relayPort: 25,
  thirdParty: "SMTP2GO, Mailgun, Amazon SES, or an on-premises relay such as SMTP2Graph or SMTP-365",
};

export const ROUTE_LABEL: Record<Route, string> = {
  oauth: "Switch the device or app to OAuth",
  connector_relay: "Relay through an IP-restricted Exchange connector",
  hve: "Move to High Volume Email (internal recipients only)",
  third_party_relay: "Send through a third-party or on-premises relay",
  graph: "Replace SMTP with Microsoft Graph sendMail",
  decommission: "Switch it off (nothing has sent recently)",
};

export interface PlanContext {
  address: string;
  facts: SenderFacts;
  tenantName: string;
  acceptedDomains: string[];
  deadlines: Deadlines;
  activity: Activity;
  shared: SharedMailbox;
  /** True when any device on this mailbox will send with OAuth, which still needs SMTP AUTH switched on. */
  oauthToo: boolean;
}

/** The tenant's MX endpoint as Microsoft usually names it. The runbook tells the technician to confirm it. */
function mxGuess(domains: string[], address: string): string {
  const own = address.split("@")[1] ?? "";
  const d = [own, ...domains].find((x) => x && !x.endsWith(".onmicrosoft.com")) ?? own;
  return d ? `${d.replace(/\./g, "-")}.mail.protection.outlook.com` : "<your-domain>.mail.protection.outlook.com";
}

/** A PowerShell single-quoted literal. Nothing inside one is expanded, and an apostrophe is doubled. */
export const psQuote = (v: string) => `'${v.replace(/['\u2018\u2019]/g, "''")}'`;
/** Text that is safe inside a Markdown code span: no backticks and no line breaks. */
const code = (v: string) => v.replace(/[`\r\n]+/g, " ");

/**
 * The step that turns SMTP AUTH off for the mailbox. It cuts off everything that signs in to it, so it
 * is held back while other devices are, or may be, still using the address.
 */
function disableStep(ctx: PlanContext): string {
  const { address, shared, oauthToo } = ctx;
  if (shared.state !== "no" && oauthToo) return `Leave SMTP AUTH on for ${address}. Another device on this mailbox sends with OAuth, which still needs it. Turning it off would stop that device.`;
  if (shared.state === "yes" && !shared.all_done) return `Do not turn password sending off for ${address} yet. It would cut off every other device that uses the address. SenderSwitch shows the command here once ${shared.total === null ? "you have confirmed how many devices there are and marked each one" : `all ${shared.total} devices are marked`} as moved.`;
  if (shared.state === "possible") return `Do not turn password sending off for ${address} until you know nothing else uses it. ${shared.reason} Answer "How many devices send from this address?" in SenderSwitch and the command appears here.`;
  return turnOff(address);
}
const turnOff = (address: string) => `When mail is flowing on the new route, turn password sending off for this mailbox so nothing can fall back to it: \`Set-CASMailbox -Identity ${code(psQuote(address))} -SmtpClientAuthenticationDisabled $true\`.`;
const markStep = "Mark the fix as applied in SenderSwitch. It then checks each new report and reopens the item if this mailbox sends with a password again.";
const testStep = (external: boolean | null) => `Send a test${external === false ? " to a member of staff" : " to one member of staff and one outside address"} and confirm it arrives.`;

function steps(route: Route, h: Hypothesis, entry: CatalogEntry | null, ctx: PlanContext): string[] {
  const name = [h.make, h.model].filter(Boolean).join(" ") || "the device";
  const only = ctx.facts.ips.length === 1 ? ctx.facts.ips[0]! : "";
  const ip = isIP(only) ? only : "<the site's public IP address>";
  switch (route) {
    case "oauth":
      return [
        entry?.min_version
          ? `Check the firmware or software version on ${name}. OAuth needs ${entry.min_version} or later. Update first if it is older.`
          : `Check that ${name} is on current firmware or software before you start. Older versions may not show the OAuth option.`,
        `Leave SMTP AUTH enabled on ${ctx.address}. OAuth sending still uses the SMTP AUTH protocol, only the sign-in changes: \`Set-CASMailbox -Identity ${code(psQuote(ctx.address))} -SmtpClientAuthenticationDisabled $false\`.`,
        `On ${name}, set the mail server to ${MS.smtpHost}, port ${MS.smtpPort}, STARTTLS, and choose the OAuth 2.0 / Microsoft 365 sign-in in place of user name and password.${entry?.notes ? ` ${entry.notes}` : ""}`,
        `Sign in as ${ctx.address} when the device or app asks, and approve the consent screen. OAuth sending needs an Entra app registration: most vendors supply their own, and an admin may need to grant consent for the organisation once.`,
        testStep(ctx.facts.externalRecipients),
        markStep,
        ...(entry?.source_urls.length ? [`Sources to check: ${entry.source_urls.slice(0, 2).join(" , ")}`] : []),
      ];
    case "connector_relay":
      return [
        `In the Exchange admin center go to Mail flow > Connectors and add a connector from "Your organization's email server" to "Office 365". Name it "Relay ${ip}". Identify the sender by IP address and enter ${ip} only. The address must be static and not shared with another organisation. Microsoft does not allow dynamic addresses, or relaying from a third-party hosted service such as an Azure VM.`,
        `Add ${ip} to the SPF record of the sending domain (\`${ip.includes(":") ? "ip6" : "ip4"}:${ip}\`), or outside recipients may mark the mail as spam.`,
        `On ${name}, set the mail server to the tenant's MX endpoint, port ${MS.relayPort}, TLS on, no user name or password. The endpoint is usually ${mxGuess(ctx.acceptedDomains, ctx.address)}. Confirm it under Settings > Domains in the Microsoft 365 admin center.`,
        `Keep the From address as ${ctx.address} or another address in one of the tenant's own domains.`,
        testStep(true),
        disableStep(ctx),
        markStep,
      ];
    case "hve":
      return [
        `Create a High Volume Email account in the Exchange admin center (Mail flow > High Volume Email) for this sender, for example hve-${ctx.address.split("@")[0]}.`,
        "Attach a billing policy to the HVE account. High Volume Email is charged per recipient through Microsoft 365 pay-as-you-go, and an account with no billing policy cannot send.",
        `On ${name}, set the mail server to ${MS.hveHost} (older guides say ${MS.hveHostLegacy}, which Microsoft plans to retire), port ${MS.hvePort}, TLS on, and sign in with the HVE account's user name and password. Microsoft has said HVE keeps accepting passwords until September 2028. If the tenant has Security Defaults on, HVE only accepts OAuth, so use a relay instead.`,
        "High Volume Email only delivers to recipients inside the organisation, at most 50 recipients and 10 MB per message. The HVE account has no mailbox, so set a Reply-To address if people reply to these emails. If this sender ever needs to reach an outside address, use a relay instead.",
        testStep(false),
        disableStep(ctx),
        markStep,
      ];
    case "third_party_relay":
      return [
        `Choose a relay. Options include ${MS.thirdParty}. SenderSwitch has no commercial preference between them.`,
        "Create the relay account, verify the sending domain with the SPF and DKIM records the provider gives you, and create a credential for this one device or app.",
        `On ${name}, replace the Microsoft 365 server settings with the relay's host, port and credential. Keep the From address as ${ctx.address}.`,
        testStep(true),
        disableStep(ctx),
        markStep,
      ];
    case "graph":
      return [
        "Register a single-tenant app in Microsoft Entra ID for this job. Do not grant it the Microsoft Graph Mail.Send application permission in Entra: that allows sending as anyone and cancels the scoping in the next step.",
        `Give the app permission to send as this one mailbox only, with RBAC for Applications in Exchange Online: create a management scope that matches ${ctx.address}, then \`New-ManagementRoleAssignment -App <app id> -Role "Application Mail.Send" -CustomResourceScope <scope>\`. Check it with \`Test-ServicePrincipalAuthorization\`.`,
        `Change the script to request a token with client credentials (a certificate is safer than a secret) and call \`POST https://graph.microsoft.com/v1.0/users/${encodeURIComponent(ctx.address)}/sendMail\`.`,
        testStep(ctx.facts.externalRecipients),
        disableStep(ctx),
        markStep,
      ];
    case "decommission":
      return [
        `Ask the client whether anything still needs to send as ${ctx.address}. The last password send was on ${ctx.activity.last_basic_day ?? "an unknown date"}.`,
        `If nothing does, turn password sending off for the mailbox: \`Set-CASMailbox -Identity ${code(psQuote(ctx.address))} -SmtpClientAuthenticationDisabled $true\`.`,
        "Leave the mailbox in place for 30 days in case a quarterly or yearly job turns up, then remove it if it is no longer needed.",
        markStep,
      ];
  }
}

function clientNote(route: Route | null, h: Hypothesis, ctx: PlanContext, blocked: string[]): string {
  const thing = h.kind === "mfp" || h.kind === "scanner" ? `the ${[h.make, h.model].filter(Boolean).join(" ") || "copier or scanner"} that emails scans` : h.kind === "script" ? "an automatic job that sends email" : `${[h.make, h.model_family].filter(Boolean).join(" ") || "a program or device"} that sends email`;
  const lead = `Microsoft is switching off an old way of sending email from Microsoft 365, starting around ${ctx.deadlines.enforcement_start}. It affects ${thing} from ${ctx.address}. If nothing is done, those emails will stop arriving, and nothing on the device will say so.`;
  if (!route) return `${lead} Before we can fix it we need one thing from you: ${blocked[0] ?? "a few details about the device"}`;
  const what: Record<Route, string> = {
    oauth: "We will change its sign-in to Microsoft's current method. This takes a few minutes at the device and someone may need to approve a sign-in prompt.",
    connector_relay: "We will set it up to hand its email to Microsoft 365 directly from your office's fixed internet address. Nothing changes for the people using it.",
    hve: "We will move it to a Microsoft service made for devices that only email staff. Nothing changes for the people using it.",
    third_party_relay: "We will route its email through a relay service, because the device cannot use Microsoft's current sign-in. Nothing changes for the people using it.",
    graph: "We will update the job so it sends through Microsoft's current interface. There is nothing for you to do.",
    decommission: "It has not sent anything recently. Unless you tell us it is still needed, we will switch it off.",
  };
  return `${lead} ${what[route]} We will test it and tell you when it is done.`;
}

export function writePlan(h: Hypothesis, d: Decision, entry: CatalogEntry | null, ctx: PlanContext): FixPlan {
  const list: string[] = [];
  if (d.route) list.push(...steps(d.route, h, entry, ctx));
  else {
    list.push(...d.blocked_on.map((q) => `Find out: ${q}`));
    list.push('Send the "Confirm this device" link to the office manager or the copier dealer. It asks for exactly these facts and takes about two minutes.');
    if (d.fallback_route) list.push(`If the answer rules out the first choice, the fix will be: ${ROUTE_LABEL[d.fallback_route].toLowerCase()}.`);
  }
  if (entry && !entry.verified_at && d.gates.oauth !== "unknown" && d.gates.oauth !== "not_applicable" && d.route !== "decommission") {
    list.unshift(`This plan rests on the catalog saying OAuth is "${entry.oauth_status.replace("_", " ")}" for ${entry.make} ${entry.family}. That came from desk research and has not been confirmed by a person. Check the vendor's page before visiting the site.`);
  }
  return {
    route: d.route,
    fallback_route: d.fallback_route,
    blocked_on: d.blocked_on,
    rationale: d.why,
    steps: list,
    client_note: clientNote(d.route, h, ctx, d.blocked_on),
    gates: d.gates,
  };
}

// ---------- per-tenant documents ----------

/** The paste-ready exemption block plus instructions. A person runs the diagnostic: SenderSwitch never does. */
export function exemptionBlock(items: { address: string; owner?: string | null; end?: string | null }[], deadlines: Deadlines): string {
  const lines = items.map((i) => i.address);
  const batches: string[] = [];
  for (let i = 0; i < lines.length; i += 10) batches.push(lines.slice(i, i + 10).join(", "));
  return [
    `Mailboxes to exempt (${lines.length} of ${deadlines.exemption_cap} allowed). Exemptions end on ${deadlines.exemption_end}.`,
    "",
    "The diagnostic takes up to 10 addresses at a time. Paste one batch, run it, then repeat with the next:",
    "",
    ...batches.map((b, i) => `Batch ${i + 1}: ${b}`),
    "",
    'How to submit: sign in as a Global Administrator or Exchange Administrator and open https://aka.ms/SMTPBasicAuthDiag. It opens the Microsoft 365 admin center with the diagnostic "Diag: SMTP Basic Auth Deprecation". Choose Run Diagnostic, choose to request a new exemption, paste a batch and choose Run Tests. Run it again afterwards to list the current exemptions and check them against this list.',
    "No setting grants the exemption: turning SMTP AUTH back on for a mailbox does not keep password sending alive. Microsoft has said blocked mail cannot be escalated to Support, because the change is planned.",
  ].join("\n");
}

const escapeRe = (v: string) => v.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * Removes what identifies the client from a finished document: every mailbox address, the tenant's name
 * and domains (including the dashed form used in the MX endpoint), mailbox names and IP addresses.
 * It runs over the whole text, so a new field added to the report cannot bypass it.
 */
function redactText(text: string, a: TenantAnalysis, alias: Map<string, string>): string {
  const swaps = new Map<string, string>();
  const add = (find: string, to: string) => {
    const key = find.trim().toLowerCase();
    if (key.length >= 2 && !swaps.has(key)) swaps.set(key, to);
  };
  const addresses = [...new Set([...a.senders.map((s) => s.address), ...a.exemptions.map((e) => e.address)])];
  for (const x of addresses) {
    add(x, alias.get(x) ?? "a mailbox");
    add(encodeURIComponent(x), "<mailbox>");
  }
  const domains = [...a.tenant.accepted_domains, ...addresses.map((x) => x.split("@")[1] ?? "")];
  // Recipient domains and any other domain the evidence recorded.
  for (const s of a.senders) for (const e of s.evidence) if (Array.isArray(e.value.external_domains)) for (const m of JSON.stringify(e.value.external_domains).matchAll(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)) domains.push(m[0]);
  for (const d of domains.filter(Boolean)) {
    add(d, "<domain>");
    add(d.replace(/\./g, "-"), "<your-domain>");
  }
  // One pass over the original text, longest first, so no replacement can break up another match.
  const longest = (xs: string[]) => xs.sort((x, y) => y.length - x.length).map(escapeRe).join("|");
  const exact = longest([...swaps.keys()]);
  const names = new Map<string, string>([[a.tenant.name.trim().toLowerCase(), "client tenant"]]);
  for (const s of a.senders) {
    const n = s.display_name?.trim().toLowerCase() ?? "";
    // One-word names ("Scanner") are ordinary words in the report and identify nobody.
    if (/\s/.test(n) && !names.has(n)) names.set(n, "<mailbox name>");
  }
  const whole = longest([...names.keys()].filter((n) => n.length >= 2));
  const parts = [exact, "[^\\s<>@\"'`(),;:]+@[a-z0-9-]+(?:\\.[a-z0-9-]+)+", whole && `(?<![\\p{L}\\p{N}])(?:${whole})(?![\\p{L}\\p{N}])`].filter(Boolean);
  let t = text.replace(new RegExp(parts.join("|"), "giu"), (m) => swaps.get(m.toLowerCase()) ?? names.get(m.toLowerCase()) ?? "<address>");
  for (const local of [...new Set(addresses.map((x) => x.split("@")[0] ?? ""))].sort((x, y) => y.length - x.length)) {
    if (local.length >= 2) t = t.replace(new RegExp(`(hve-|["\u201c])${escapeRe(local)}(?!\\w|[.-]\\w)`, "gi"), "$1<mailbox>");
  }
  for (const ip of findIps(t)) t = t.replace(new RegExp(escapeRe(ip), "gi"), "<IP address>");
  return t;
}

/** Every IP address in a piece of text, longest first, including one glued to a prefix such as "ip6:". */
function findIps(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.split(/[^0-9a-fA-F:.]+/)) {
    for (const tok of [raw, raw.replace(/[.:]+$/, "")]) {
      let rest = tok;
      while (rest.length >= 3) {
        if (isIP(rest)) {
          found.add(rest);
          break;
        }
        const cut = rest.indexOf(":");
        if (cut === -1) break;
        rest = rest.slice(cut + 1);
      }
    }
  }
  return [...found].sort((x, y) => y.length - x.length);
}

export function runbookMarkdown(a: TenantAnalysis, deadlines: Deadlines, opts: { redact?: boolean } = {}): string {
  const alias = new Map<string, string>();
  for (const s of a.senders) alias.set(s.address, `Mailbox ${alias.size + 1}`);
  for (const e of a.exemptions) if (!alias.has(e.address)) alias.set(e.address, `Mailbox ${alias.size + 1}`);
  const mask = (addr: string) => (opts.redact ? (alias.get(addr) ?? "a mailbox") : addr);
  const out: string[] = [];
  out.push(`# SMTP AUTH cutover runbook: ${opts.redact ? "client tenant" : a.tenant.name}`, "");
  out.push(`Data collected ${a.generated_at.slice(0, 10)}. Microsoft starts refusing password-based SMTP sending around ${deadlines.enforcement_start}. Exemptions cover at most ${deadlines.exemption_cap} mailboxes and end on ${deadlines.exemption_end}.`, "");
  const need = a.senders.filter((s) => s.needs_fact).length;
  out.push(`- Password-based senders: ${a.senders.length}`, `- Already on OAuth: ${a.already_oauth}`, `- Senders that need one more fact: ${need}`, `- Enforcement in this tenant: ${a.enforcement.replace("_", " ")}`, "");
  if (a.source_notes.length) out.push("## Data that was missing", "", ...a.source_notes.map((n) => `- ${opts.redact ? n.replace(/\s*\([\s\S]*\)/, "") : n}`), "");
  for (const s of a.senders) {
    const total = s.shared?.total ?? null;
    out.push(`## ${mask(s.address)}`, "");
    out.push(`${s.basic_last_30d} password sends in the last 30 days (${s.basic_total} in the report). Last one: ${s.last_basic_day ?? "none"}.`, "");
    if (s.shared?.state === "yes") out.push(`**Several devices share this mailbox.** ${s.shared.reason} ${total === null ? "The total has not been confirmed." : `${s.shared.known} of ${total} identified, ${s.shared.done} moved.`} Give each its own mailbox or sending identity so one can be fixed and checked without the others.`, "");
    else if (s.shared?.state === "possible") out.push(`**This mailbox may be shared.** ${s.shared.reason} Count the devices on site before treating it as fixed.`, "");
    for (const d of s.devices) {
      const h = d.hypothesis;
      // Questions may be written by the model or name the site, so a shared copy uses fixed wording.
      const own = opts.redact ? h.missing_facts : [];
      const fixed = "What is the make, model and firmware version of the device or program that sends from this mailbox?";
      const ask = (q: string) => (own.includes(q) ? fixed : q);
      const step = (st: string) => (st.startsWith("Find out: ") ? `Find out: ${ask(st.slice(10))}` : st);
      const title = [h.make, h.model].filter(Boolean).join(" ") || (h.kind === "script" ? "Script or scheduled job" : h.kind === "mfp" ? "Copier or scanner (make and model unknown)" : "Unknown sender");
      out.push(`### ${title}${d.done_day ? ` (moved on ${d.done_day})` : ""}`, "");
      out.push(`- Confidence: **${h.confidence}**. ${h.confidence_reason}`);
      out.push(`- Fix: **${d.plan.route ? ROUTE_LABEL[d.plan.route] : "Needs 1 fact"}**. ${d.plan.rationale}`);
      if (d.plan.blocked_on.length) out.push(`- Blocked on: ${d.plan.blocked_on.map(ask).join(" ")}`);
      out.push("", ...d.plan.steps.map((st, i) => `${i + 1}. ${step(st)}`), "");
      const cited = s.evidence.filter((e) => h.cited_evidence_ids.includes(e.id) || (e.kind === "catalog" && e.value.id === h.catalog_id));
      // Subject lines, mailbox names, IP addresses and recipient domains describe the client, so a
      // redacted copy lists only what came from the public device catalog.
      const shown = opts.redact ? cited.filter((e) => e.kind === "catalog") : cited;
      out.push("Evidence:", ...shown.map((e) => `- [${e.id}] ${e.summary}`));
      if (shown.length < cited.length) out.push(`- ${cited.length - shown.length} more ${cited.length - shown.length === 1 ? "item" : "items"} from the client's own mail data, hidden in this shared copy.`);
      out.push("");
    }
    if (s.verification) out.push(`Follow-up check: ${s.verification.detail}`, "");
  }
  const inc = a.exemptions.filter((e) => e.included);
  if (inc.length) {
    out.push("## Exemption list", "", "Ranked by how hard each sender is to move and how much it matters. Only request an exemption for senders that cannot be moved before enforcement.", "");
    out.push(...inc.map((e) => `${e.rank}. ${mask(e.address)}: ${e.reason}`), "");
    const cut = a.exemptions.filter((e) => !e.included);
    if (cut.length) out.push(`Not on the list (${cut.length}): ${cut.map((e) => mask(e.address)).join(", ")}. ${cut[0]!.excluded_reason}`, "");
  }
  const text = out.join("\n");
  return opts.redact ? redactText(text, a, alias) : text;
}

export function clientEmail(a: TenantAnalysis, deadlines: Deadlines): string {
  const lines = [`Subject: Action needed before ${deadlines.enforcement_start}: scan-to-email and automatic emails`, "", "Hello,", ""];
  lines.push(`Microsoft is switching off an old, password-based way of sending email through Microsoft 365. It starts around ${deadlines.enforcement_start}. We checked your account and found ${a.senders.length} ${a.senders.length === 1 ? "thing" : "things"} still using it:`, "");
  for (const s of a.senders) for (const d of s.devices) lines.push(`- ${s.address}: ${d.plan.client_note.replace(/^Microsoft is switching off[^.]*\.\s*/, "").replace(/^It affects /, "").replace(/ If nothing is done, those emails will stop arriving[^.]*\./, "")}`);
  lines.push("", "If nothing is done, those emails will silently stop arriving. We will make the changes and confirm each one with you.", "", "Regards");
  return lines.join("\n");
}

export type { ExemptionCandidate };
