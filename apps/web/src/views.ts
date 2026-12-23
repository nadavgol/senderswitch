/** Server-rendered HTML. Every value that came from a tenant, an upload or a form goes through h(). */
import { CATALOG, MS, ROUTE_LABEL, type Deadlines, type SenderResult } from "../../../packages/engine/src/index.ts";
import { pendingAlertEmail, type SessionUser } from "./services/accounts.ts";
import { deviceKey, type ConfirmationRow, type ExemptionView, type SenderRow, type Submission, type TenantRow } from "./services/runs.ts";

export const h = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const day = (ms: number | null) => (ms ? new Date(ms).toISOString().slice(0, 10) : "never");

const CSS = `
:root{--ink:#16202a;--mute:#5b6875;--line:#dde3ea;--bg:#f6f8fa;--card:#fff;--accent:#0b5cad;--ok:#17723a;--warn:#9a5b00;--bad:#b3261e}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink);background:var(--bg)}
a{color:var(--accent)}header.top{background:var(--card);border-bottom:1px solid var(--line)}
.wrap{max-width:1040px;margin:0 auto;padding:0 20px}header.top .wrap{display:flex;gap:18px;align-items:center;height:54px}
.brand{font-weight:700;color:var(--ink);text-decoration:none;margin-right:auto}nav a{text-decoration:none;margin-left:14px}
main{padding:28px 0 60px}h1{font-size:26px;line-height:1.2;margin:0 0 8px}h2{font-size:18px;margin:28px 0 8px}h3{font-size:15px;margin:18px 0 6px}
.lede{color:var(--mute);max-width:70ch;margin:0 0 18px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px 18px;margin:12px 0}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:8px}
th,td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;text-transform:uppercase;letter-spacing:.04em;color:var(--mute)}
tr:last-child td{border-bottom:0}.num{text-align:right;font-variant-numeric:tabular-nums}
.chip{display:inline-block;font-size:12px;font-weight:600;padding:1px 8px;border-radius:99px;border:1px solid currentColor;white-space:nowrap}
.high,.ok{color:var(--ok)}.medium,.warn{color:var(--warn)}.low,.bad{color:var(--bad)}.mute{color:var(--mute)}
.btn{display:inline-block;background:var(--accent);color:#fff;border:0;border-radius:6px;padding:8px 14px;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}
.btn.ghost{background:transparent;color:var(--accent);border:1px solid var(--accent)}.btn.small{padding:4px 10px;font-size:13px}
form.inline{display:inline}input,select,textarea{font:inherit;padding:7px 9px;border:1px solid #b8c2cc;border-radius:6px;max-width:100%}
label{display:block;font-weight:600;margin:12px 0 4px}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
.stat{display:flex;gap:26px;flex-wrap:wrap}.stat div b{display:block;font-size:24px;font-variant-numeric:tabular-nums}
.flash{border-left:4px solid var(--accent);background:#eaf2fb;padding:10px 14px;margin:12px 0;border-radius:4px;overflow-wrap:anywhere}.flash.bad{border-color:var(--bad);background:#fdecea}
ol.steps li{margin:6px 0}code,pre{font:13px ui-monospace,Menlo,monospace;background:#eef1f4;border-radius:4px}code{padding:1px 4px}pre{padding:12px;overflow:auto;white-space:pre-wrap}
ul.ev{padding-left:18px;color:var(--mute)}footer{color:var(--mute);font-size:13px;padding:20px 0}
@media (max-width:640px){th:nth-child(n+4),td:nth-child(n+4){display:none}}
`;

export function layout(title: string, body: string, user: SessionUser | null = null, opts: { description?: string } = {}): string {
  const nav = user
    ? `<nav><a href="/app">Clients</a><a href="/app/upload">Upload</a><a href="/app/audit">Audit log</a><a href="/app/billing">Billing</a><a href="/app/settings">Settings</a></nav>
       <form class="inline" method="post" action="/logout"><input type="hidden" name="csrf" value="${h(user.csrf)}"><button class="btn ghost small">Sign out</button></form>`
    : `<nav><a href="/#pricing">Pricing</a><a href="/login">Sign in</a></nav>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${h(title)}</title>${opts.description ? `<meta name="description" content="${h(opts.description)}">` : ""}<style>${CSS}</style></head>
<body><header class="top"><div class="wrap"><a class="brand" href="${user ? "/app" : "/"}">SenderSwitch</a>${nav}</div></header>
<main><div class="wrap">${body}</div></main><div class="wrap"><footer>SenderSwitch reads reports. It never changes a tenant or a device.</footer></div></body></html>`;
}

const csrf = (u: SessionUser) => `<input type="hidden" name="csrf" value="${h(u.csrf)}">`;
const flash = (msg?: string | null, bad = false) => (msg ? `<div class="flash${bad ? " bad" : ""}">${h(msg)}</div>` : "");
const upgrade = (msg: string) => `<div class="flash">${h(msg)} <a href="/app/billing">See plans</a></div>`;

/** A small Markdown subset: headings, lists, bold and inline code. Input is escaped first. */
export function md(src: string): string {
  const inline = (s: string) => h(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const line of src.split("\n")) {
    const m = /^(#{1,3}) (.*)$/.exec(line);
    const li = /^(-|\d+\.) (.*)$/.exec(line);
    if (li) {
      const want = li[1] === "-" ? "ul" : "ol";
      if (list !== want) {
        close();
        out.push(`<${want}${want === "ol" ? ' class="steps"' : ""}>`);
        list = want;
      }
      out.push(`<li>${inline(li[2]!)}</li>`);
      continue;
    }
    close();
    if (m) out.push(`<h${m[1]!.length}>${inline(m[2]!)}</h${m[1]!.length}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  close();
  return out.join("\n");
}

// ---------- public pages ----------

const PRICING = `<h2 id="pricing">Pricing</h2>
<table><tr><th>Plan</th><th>Price</th><th>What you get</th></tr>
<tr><td><b>Free</b></td><td>$0</td><td>One client tenant: the full report, runbook and exemption list, plus three re-checks.</td></tr>
<tr><td><b>Cutover</b></td><td>$9 per tenant per month, $99 minimum. Cancel any time.</td><td>Every tenant side by side, unlimited re-checks, alerts, and the follow-up check on every fix.</td></tr>
<tr><td><b>Cutover Pack</b></td><td>$29 per tenant, once</td><td>The same, paid once per tenant, with checks until 30 June 2027.</td></tr></table>`;

export function landing(dl: Deadlines, daysToEnforcement: number): string {
  return layout(
    "SenderSwitch: find every copier and app still emailing with a password",
    `<h1>Find every copier, scanner and script still emailing through Microsoft 365 with a password</h1>
<p class="lede">Microsoft starts refusing password-based SMTP sending around ${h(dl.enforcement_start)}${daysToEnforcement > 0 ? `, ${daysToEnforcement} days from now` : ""}. Exemptions cover ${dl.exemption_cap} mailboxes per tenant and end on ${h(dl.exemption_end)}. When a sender breaks, nothing says so: the copier looks like it sent the scan.</p>
<p><a class="btn" href="/login">Run it free on one tenant</a> &nbsp; <a href="/scan-to-email-stopped-microsoft-365">Scan to email already stopped?</a></p>
<div class="card"><h3>What you get for each client</h3><ol class="steps">
<li><b>Every password sender</b>, taken from the SMTP AUTH clients report you already have.</li>
<li><b>The device or app behind each mailbox</b>, with the evidence and a confidence level you can check.</li>
<li><b>The right fix for each one</b>: OAuth, an IP-restricted connector, High Volume Email, a relay, or Graph for in-house code.</li>
<li><b>A runbook and a client email</b>, plus a ranked exemption list ready to paste into Microsoft's diagnostic.</li>
<li><b>A follow-up check</b> on every fix, which reopens the item if the mailbox sends with a password again.</li></ol>
<p class="mute">No admin consent needed to try it. Run one read-only script, or upload the report CSV, and the report is ready in minutes.</p></div>
${PRICING}`,
    null,
    { description: "For MSPs: find every device and app still using Basic auth SMTP in each Microsoft 365 tenant, get the right fix for each, and track it until none are left." },
  );
}

const TREE = `<h2>Which fix fits</h2><ol class="steps">
<li><b>The device or app supports OAuth:</b> switch its sign-in to OAuth and keep using ${MS.smtpHost} on port ${MS.smtpPort}.</li>
<li><b>No OAuth, it only emails staff:</b> move it to High Volume Email (${MS.hveHost}, port ${MS.hvePort}). HVE cannot reach outside recipients.</li>
<li><b>No OAuth, it emails outside addresses, the site has a static IP:</b> relay through an Exchange connector locked to that IP.</li>
<li><b>No OAuth, outside addresses, no static IP:</b> use a third-party or on-premises relay.</li>
<li><b>In-house code or a script:</b> replace SMTP with Microsoft Graph sendMail, scoped to one mailbox.</li></ol>
<p><a class="btn" href="/login">Check one tenant free</a></p>`;

export const SEO: Record<string, { title: string; body: string }> = {
  "errors/535-5-7-139": {
    title: "535 5.7.139 Authentication unsuccessful, basic authentication is disabled",
    body: `<p class="lede">A device or program tried to send through Microsoft 365 with a user name and password, and Exchange Online refused the sign-in. The message was never accepted, so it will not appear in message trace.</p>
<p>This reply has two common causes: SMTP AUTH is switched off for the mailbox or the tenant, or Microsoft has disabled Basic authentication for SMTP sending. Microsoft has not published which reply its 2027 change returns, so treat either this code or 550 5.7.30 as the sign.</p>
<p>Turning SMTP AUTH back on for the mailbox does not exempt it from Microsoft's change. Only the admin-center diagnostic does, for up to 50 mailboxes, until 31 March 2027.</p>`,
  },
  "errors/550-5-7-30": {
    title: "550 5.7.30 Basic authentication is not supported for Client Submission",
    body: `<p class="lede">This is the reply Microsoft has published for a client that connects to smtp.office365.com with a user name and password once Basic authentication is permanently disabled.</p>
<p>The sender has to move to OAuth or to a different way of sending. Nothing on the tenant side re-enables password sending.</p>`,
  },
  "smtp-basic-auth-exemption": {
    title: "How to request the SMTP AUTH Basic authentication exemption",
    body: `<p class="lede">Microsoft's self-service diagnostic exempts up to 50 mailboxes per tenant until 31 March 2027. It needs a Global Administrator or Exchange Administrator.</p>
<ol class="steps"><li>Open <code>https://aka.ms/SMTPBasicAuthDiag</code>. It opens the Microsoft 365 admin center with the diagnostic "Diag: SMTP Basic Auth Deprecation".</li>
<li>Choose Run Diagnostic, then choose to request a new exemption.</li><li>Enter up to 10 mailbox addresses separated by commas and choose Run Tests. Repeat for the next 10.</li>
<li>Run it again to list the current exemptions.</li></ol>
<p>No setting grants the exemption, and Microsoft has said blocked mail cannot be escalated to Support. Exempt only what cannot be moved in time, and give each one an owner and an end date.</p>`,
  },
  "scan-to-email-stopped-microsoft-365": {
    title: "Scan to email stopped working with Microsoft 365",
    body: `<p class="lede">If scans stopped arriving and the copier shows no error, the most likely cause in 2027 is that Microsoft now refuses the copier's password sign-in. The copier reports success because it handed the message off before the refusal mattered to it.</p>
<p>Check the Exchange admin center under Reports, Mail flow, SMTP AUTH clients. A mailbox listed with Basic Auth is one that will stop, or already has.</p>`,
  },
};

export function seoPage(key: string): string | null {
  const p = SEO[key];
  return p ? layout(p.title, `<h1>${h(p.title)}</h1>${p.body}${TREE}`, null, { description: p.title }) : null;
}

export function copierPage(make: string): string | null {
  const entries = CATALOG.filter((e) => e.kind === "mfp" && e.make.toLowerCase().replace(/[^a-z]/g, "") === make.toLowerCase().replace(/[^a-z]/g, ""));
  if (!entries.length) return null;
  const name = entries[0]!.make;
  const label = { yes: "Supported", no: "Not supported", firmware_dependent: "Depends on firmware or model", unknown: "Not established" } as const;
  return layout(
    `${name} scan to email and Microsoft 365 OAuth`,
    `<h1>${h(name)} scan to email after Microsoft's Basic auth change</h1>
<p class="lede">Whether a ${h(name)} device can keep sending through Microsoft 365 depends on whether it can sign in with OAuth 2.0. This is what we found in vendor documentation. Check the linked source for your exact model before a site visit.</p>
${entries.map((e) => `<div class="card"><h3>${h(e.family)}</h3><p><b>OAuth for sending email: ${label[e.oauth_status]}</b>${e.min_version ? ` (minimum: ${h(e.min_version)})` : ""}</p><p>${h(e.notes)}</p>${e.source_urls.length ? `<p class="mute">Sources: ${e.source_urls.map((u) => `<a rel="nofollow noopener" href="${h(u)}">${h(new URL(u).hostname)}</a>`).join(", ")}. Researched ${h(e.researched_at ?? "")}.</p>` : ""}</div>`).join("")}${TREE}`,
    null,
    { description: `Which ${name} copiers and scanners support OAuth 2.0 for Microsoft 365 scan to email, and what to do with the ones that do not.` },
  );
}

export const loginPage = (msg?: string, bad = false) =>
  layout("Sign in to SenderSwitch", `<h1>Sign in</h1><p class="lede">Enter your work email and we will send a sign-in link. No password and no card.</p>${flash(msg, bad)}
<form method="post" action="/login"><label for="email">Work email</label><input id="email" name="email" type="email" required autocomplete="email" size="34"> <button class="btn">Email me a link</button></form>`);

// ---------- app pages ----------

const STATUS: Record<string, [string, string]> = { found: ["Found", "bad"], planned: ["Planned", "warn"], in_progress: ["Fix applied, checking", "warn"], verified_clear: ["Verified clear", "ok"], exempted: ["Exempted", "warn"], done: ["Done", "ok"], needs_review: ["Needs review", "bad"] };
const statusChip = (s: string) => `<span class="chip ${STATUS[s]?.[1] ?? "mute"}">${h(STATUS[s]?.[0] ?? s)}</span>`;
const bandChip = (b?: string) => (b ? `<span class="chip ${h(b)}">${h(b[0]!.toUpperCase() + b.slice(1))}</span>` : "");

export function homePage(u: SessionUser, tenants: TenantRow[], dl: Deadlines, daysLeft: number, alerts: { message: string; severity: string; created_at: number }[], msg?: string): string {
  const paid = u.account.plan !== "free";
  const rows = tenants
    .map((t) => {
      const s = JSON.parse(t.summary_json) as Record<string, number>;
      return `<tr><td><a href="/app/tenants/${h(t.id)}">${h(t.display_name)}</a></td><td class="num">${s.senders_left ?? 0}</td><td class="num">${s.high ?? 0} / ${s.medium ?? 0} / ${s.low ?? 0}</td><td class="num">${s.needs_fact ?? 0}</td><td class="num">${s.exempt_candidates ?? 0} of ${dl.exemption_cap}</td><td>${h(t.enforcement.replace("_", " "))}</td><td>${day(t.last_run_at)}</td></tr>`;
    })
    .join("");
  return layout(
    "Clients",
    `<h1>Clients</h1><p class="lede">${daysLeft > 0 ? `${daysLeft} days until Microsoft starts enforcing (around ${h(dl.enforcement_start)}).` : "Microsoft's enforcement window has started."} Exemptions end on ${h(dl.exemption_end)}.</p>${flash(msg)}
${alerts.length ? `<div class="card"><h3>Recent alerts</h3><ul>${alerts.map((a) => `<li class="${a.severity === "urgent" ? "bad" : ""}">${day(a.created_at)}: ${h(a.message)}</li>`).join("")}</ul></div>` : ""}
${tenants.length ? `<table><tr><th>Client</th><th class="num">Senders left</th><th class="num">High / Med / Low</th><th class="num">Need 1 fact</th><th class="num">Exemption list</th><th>Enforcement</th><th>Last data</th></tr>${rows}</table>` : `<div class="card"><p>No clients yet. Upload the first report to see every password sender and the fix for each.</p></div>`}
<p><a class="btn" href="/app/upload">Upload a report</a></p>${!paid && tenants.length ? upgrade("The free plan covers one client. Add the rest to see them side by side, ranked by risk.") : ""}`,
    u,
  );
}

export function uploadPage(u: SessionUser, tenants: TenantRow[], error?: string, limit = false): string {
  return layout(
    "Upload a report",
    `<h1>Upload a report</h1><p class="lede">Two ways to bring a tenant's data in. Neither gives SenderSwitch any access to the tenant.</p>${limit && error ? upgrade(error) : flash(error, true)}
<div class="card"><h3>Best: the collection script</h3><p>Run this in PowerShell 7 as a user who can read Exchange settings (Global Reader is enough). It only reads, and it writes one JSON file to upload here.</p>
<pre>./Get-SenderSwitchBundle.ps1 -SmtpAuthReportCsv ./smtp-auth-clients.csv</pre>
<p class="mute">Microsoft offers no way to pull the SMTP AUTH clients report by script, so export it first: Exchange admin center, Reports, Mail flow, SMTP AUTH clients, set the range to 90 days, Export. The script adds mailbox settings, sign-in addresses and message trace, which is what lets SenderSwitch name the device.</p></div>
<div class="card"><h3>Quickest: the report CSV on its own</h3><p>Upload the exported CSV directly. You get every sender and a plan, at lower confidence, with a link to send the office for the facts that are missing.</p></div>
<form method="post" action="/app/upload" enctype="multipart/form-data">${csrf(u)}
<label for="file">Bundle (.json) or report (.csv)</label><input id="file" type="file" name="file" accept=".json,.csv,application/json,text/csv" required>
<label for="tenant">Client</label><select id="tenant" name="tenant_id"><option value="">New client</option>${tenants.map((t) => `<option value="${h(t.id)}">${h(t.display_name)} (re-check)</option>`).join("")}</select>
<label for="name">Client name <span class="mute">(for a CSV for a new client)</span></label><input id="name" name="tenant_name" maxlength="120" size="34">
<label for="period">Period the CSV covers</label><select id="period" name="period_days"><option value="90">Last 90 days</option><option value="30">Last 30 days</option><option value="7">Last 7 days (a re-check after a fix)</option></select>
<p><button class="btn">Analyse</button></p></form>`,
    u,
  );
}

function deviceTitle(s: SenderResult): string {
  const hy = s.devices[0]?.hypothesis;
  if (!hy) return "Unknown";
  if (s.devices.length > 1) return s.devices.map((d) => [d.hypothesis.make, d.hypothesis.model].filter(Boolean).join(" ")).join(" + ");
  return [hy.make, hy.model].filter(Boolean).join(" ") || { mfp: "Copier or scanner", scanner: "Scanner", script: "Script or scheduled job", app: "Application", nas: "NAS", backup: "Backup software", other: "Unknown sender" }[hy.kind];
}

export function tenantPage(u: SessionUser, t: TenantRow, senders: { row: SenderRow; a: SenderResult }[], notes: string[], dl: Deadlines, msg?: string): string {
  const s = JSON.parse(t.summary_json) as Record<string, number>;
  const rows = senders
    .map(({ row, a }) => {
      const d = a.devices[0];
      const fix = d?.plan.route ? ROUTE_LABEL[d.plan.route] : `<b>Needs 1 fact:</b> ${h(a.needs_fact ?? "")}`;
      return `<tr><td><a href="/app/senders/${h(row.id)}">${h(row.address)}</a><br><span class="mute">${h(deviceTitle(a))}</span>${a.shared?.state === "yes" ? ` <span class="chip warn">${a.shared.total ?? `${a.shared.known} or more`} devices, ${a.shared.done} moved</span>` : a.shared?.state === "possible" ? ' <span class="chip warn">may be shared</span>' : ""}</td><td>${bandChip(d?.hypothesis.confidence)}</td><td>${d?.plan.route ? h(fix) : fix}${a.awaiting_analysis ? '<br><span class="mute">Awaiting analysis</span>' : ""}</td><td class="num">${a.basic_last_30d}</td><td>${statusChip(row.status)}</td></tr>`;
    })
    .join("");
  return layout(
    t.display_name,
    `<h1>${h(t.display_name)}</h1><p class="lede">Data from ${day(t.last_run_at)}. Enforcement in this tenant: ${h(t.enforcement.replace("_", " "))}.</p>${flash(msg)}
<div class="card stat"><div><b>${s.senders_left ?? 0}</b>password senders left</div><div><b>${s.needs_fact ?? 0}</b>need one fact</div><div><b>${s.already_oauth ?? 0}</b>already on OAuth</div><div><b>${s.exempt_candidates ?? 0} of ${dl.exemption_cap}</b>on the exemption list</div></div>
${notes.length ? `<div class="card"><h3>Data that was missing</h3><ul>${notes.map((n) => `<li>${h(n)}</li>`).join("")}</ul></div>` : ""}
<table><tr><th>Mailbox and device</th><th>Confidence</th><th>Fix</th><th class="num">Sends, 30 days</th><th>Status</th></tr>${rows || '<tr><td colspan="5">No password senders found.</td></tr>'}</table>
<div class="row" style="margin-top:16px"><a class="btn" href="/app/tenants/${h(t.id)}/runbook.pdf">Runbook (PDF)</a><a class="btn ghost" href="/app/tenants/${h(t.id)}/runbook.md">Runbook (Markdown)</a><a class="btn ghost" href="/app/tenants/${h(t.id)}/client-email">Client email</a><a class="btn ghost" href="/app/tenants/${h(t.id)}/exemptions">Exemption list</a>
<form class="inline" method="post" action="/app/tenants/${h(t.id)}/share">${csrf(u)}<button class="btn ghost">Create share link</button></form></div>`,
    u,
  );
}

export function senderPage(u: SessionUser, t: TenantRow, row: SenderRow, a: SenderResult, pending: ConfirmationRow[], timeline: { at: number; actor: string; action: string; detail_json: string }[], msg?: string): string {
  const deviceForm = (d: SenderResult["devices"][number]) =>
    d.hypothesis.make && d.hypothesis.model
      ? `<form class="row" method="post" action="/app/senders/${h(row.id)}/devices">${csrf(u)}<input type="hidden" name="device" value="${h(deviceKey(d))}">${d.done_day ? `<b>Moved on ${h(d.done_day)}</b> <button class="btn small ghost" name="action" value="undo">Not moved after all</button>` : '<button class="btn small" name="action" value="done">Mark this device as moved</button>'}${d.device_id ? ' <button class="btn small ghost" name="action" value="remove">Remove from the list</button>' : ""}</form>`
      : '<p class="mute">Add this device with its make and model below before marking it as moved.</p>';
  const devices = a.devices
    .map((d) => {
      const hy = d.hypothesis;
      const cited = a.evidence.filter((e) => hy.cited_evidence_ids.includes(e.id) || (e.kind === "catalog" && e.value.id === hy.catalog_id));
      return `<div class="card"><h3>${h([hy.make, hy.model].filter(Boolean).join(" ") || hy.role)} ${bandChip(hy.confidence)}</h3>
${a.shared?.state === "yes" ? deviceForm(d) : ""}<p>${h(hy.confidence_reason)} <span class="mute">Proposed by ${hy.source === "llm" ? "the model, scored by rules" : "rules"}.</span></p>
<p><b>Fix: ${h(d.plan.route ? ROUTE_LABEL[d.plan.route] : "Needs 1 fact")}</b><br>${h(d.plan.rationale)}</p>
<p class="mute">Gates: OAuth ${h(String(d.plan.gates.oauth).replace("_", " "))}. Static IP ${h(d.plan.gates.static_ip)}. Outside recipients ${d.plan.gates.external_recipients === null ? "unknown" : d.plan.gates.external_recipients ? "yes" : "no"}.</p>
<ol class="steps">${d.plan.steps.map((st) => `<li>${md(st).replace(/^<p>|<\/p>$/g, "")}</li>`).join("")}</ol>
<h3>Evidence</h3><ul class="ev">${cited.map((e) => `<li>[${h(e.id)}] ${h(e.summary)}</li>`).join("")}</ul>
<h3>Note for the client</h3><p>${h(d.plan.client_note)}</p></div>`;
    })
    .join("");
  const sh = a.shared;
  const confs = pending
    .map((c) => {
      const sub = JSON.parse(c.submitted_json ?? "{}") as Submission;
      const yn = (v: boolean | null, name: string) => `<select name="${name}"><option value="">Not sure</option><option value="yes"${v === true ? " selected" : ""}>Yes</option><option value="no"${v === false ? " selected" : ""}>No</option></select>`;
      return `<div class="card"><h3>Confirmation waiting for you</h3><p>The office wrote: <b>${h(sub.device_text || "(nothing)")}</b>${sub.extracted ? `<br>Read from their photo: ${h([sub.extracted.make, sub.extracted.model].filter(Boolean).join(" ") || "nothing legible")}${sub.extracted.firmware ? `, firmware ${h(sub.extracted.firmware)}` : ""}` : ""}</p>
<form method="post" action="/app/confirmations/${h(c.id)}">${csrf(u)}<div class="row"><input name="make" placeholder="Make" value="${h(sub.extracted?.make ?? "")}"><input name="model" placeholder="Model" value="${h(sub.extracted?.model ?? "")}"><input name="firmware" placeholder="Firmware" value="${h(sub.extracted?.firmware ?? "")}"></div>
<div class="row" style="margin-top:8px">Fixed IP ${yn(sub.static_ip, "static_ip")} Emails outside the company ${yn(sub.external_recipients, "external")} Devices on this mailbox <input type="number" name="device_count" min="1" max="20" value="${h(String(sub.device_count ?? ""))}"></div>
<p><button class="btn" name="decision" value="accept">Accept and recompute the plan</button> <button class="btn ghost" name="decision" value="reject">Reject</button></p></form></div>`;
    })
    .join("");
  const ready = !!a.devices[0]?.plan.route;
  return layout(
    row.address,
    `<p><a href="/app/tenants/${h(t.id)}">${h(t.display_name)}</a></p><h1>${h(row.address)} ${statusChip(row.status)}</h1>
<p class="lede">${a.basic_last_30d} password sends in the last 30 days (${a.basic_total} in the report). Last one: ${h(a.last_basic_day ?? "none")}.</p>${flash(msg)}
${sh?.state === "yes" ? `<div class="flash"><b>Several devices share this mailbox.</b> ${h(sh.reason)} ${sh.total === null ? "The total has not been confirmed." : `${sh.known} of ${sh.total} identified, ${sh.done} moved.`} Give each its own mailbox or sending identity so one can be fixed and checked without the others. Password sending must stay on until every device has moved.</div>` : sh?.state === "possible" ? `<div class="flash"><b>This mailbox may be shared.</b> ${h(sh.reason)}</div>` : ""}
${a.verification ? `<div class="flash">Follow-up check: ${h(a.verification.detail)}</div>` : ""}
${a.needs_fact ? `<div class="card"><h3>Needs 1 fact</h3><p>${h(a.needs_fact)}</p><form method="post" action="/app/senders/${h(row.id)}/confirm-links">${csrf(u)}<button class="btn">Create a "Confirm this device" link</button> <span class="mute">Send it to the office manager or copier dealer. No login, four questions, optional photo of the label.</span></form></div>` : ""}
${confs}${devices}
<div class="card"><h3>Already know the answer?</h3>${sh?.state === "yes" ? "<p>Each make and model you save here is added to this mailbox's list. Add identical machines once each.</p>" : ""}<form method="post" action="/app/senders/${h(row.id)}/facts">${csrf(u)}<div class="row"><input name="make" placeholder="Make"><input name="model" placeholder="Model"><input name="firmware" placeholder="Firmware"></div>
<div class="row" style="margin-top:8px">Fixed IP <select name="static_ip"><option value="">Not sure</option><option value="yes">Yes</option><option value="no">No</option></select> Emails outside the company <select name="external"><option value="">Not sure</option><option value="yes">Yes</option><option value="no">No</option></select> Devices on this mailbox <input type="number" name="device_count" min="1" max="20"> <button class="btn small">Save and recompute</button></div></form></div>
${ready && (sh?.state !== "yes" || sh.all_done) && row.status !== "in_progress" && row.status !== "verified_clear" ? `<div class="card"><h3>Done the steps?</h3><form method="post" action="/app/senders/${h(row.id)}/applied">${csrf(u)}<input name="note" placeholder="Optional note" size="40" maxlength="500"> <button class="btn">Mark the fix as applied</button></form><p class="mute">The follow-up check starts from this moment.</p></div>` : ""}
<h2>Timeline</h2><table><tr><th>When</th><th>Who</th><th>What</th></tr>${timeline.map((e) => `<tr><td>${new Date(e.at).toISOString().slice(0, 16).replace("T", " ")}</td><td>${h(e.actor === "agent" || e.actor === "public_form" ? e.actor : "user")}</td><td>${h(e.action)}</td></tr>`).join("")}</table>`,
    u,
  );
}

export function exemptionsPage(u: SessionUser, t: TenantRow, view: { status: string; submitted_at: number | null; items: ExemptionView[] }, block: string, dl: Deadlines, msg?: string): string {
  const row = (i: ExemptionView) => `<tr><td class="num">${i.rank}</td><td>${h(i.address)}<br><span class="mute">${h(i.included ? i.reason : (i.excluded_reason ?? ""))}</span></td>
<td><form class="row" method="post" action="/app/tenants/${h(t.id)}/exemptions">${csrf(u)}<input type="hidden" name="sender_id" value="${h(i.sender_id)}"><input name="owner_name" placeholder="Owner" value="${h(i.owner_name ?? "")}" size="14"><input type="date" name="target_end_date" value="${h(i.target_end_date ?? "")}" max="${h(dl.exemption_end)}"><label style="margin:0;font-weight:400"><input type="checkbox" name="excluded" value="1"${i.included ? "" : " checked"}> leave off</label><button class="btn small ghost">Save</button></form></td></tr>`;
  const inc = view.items.filter((i) => i.included);
  return layout(
    `Exemptions: ${t.display_name}`,
    `<p><a href="/app/tenants/${h(t.id)}">${h(t.display_name)}</a></p><h1>Exemption list</h1>
<p class="lede">Microsoft allows ${dl.exemption_cap} exempt mailboxes per tenant, until ${h(dl.exemption_end)}. This list ranks the senders that are hardest to move and matter most. Only a person can submit it: SenderSwitch never runs the diagnostic.</p>${flash(msg)}
<p><b>${inc.length} of ${dl.exemption_cap}</b> on the list. ${view.status === "submitted" ? `Marked as submitted on ${day(view.submitted_at)}.` : "Not submitted yet."}</p>
<table><tr><th class="num">Rank</th><th>Mailbox</th><th>Owner, end date</th></tr>${view.items.map(row).join("") || '<tr><td colspan="3">Nothing needs an exemption.</td></tr>'}</table>
${inc.length ? `<h2>Ready to paste</h2><pre>${h(block)}</pre><form method="post" action="/app/tenants/${h(t.id)}/exemptions/submitted">${csrf(u)}<button class="btn">I have submitted these in the admin center</button></form>` : ""}`,
    u,
  );
}

export function auditPage(u: SessionUser, events: { at: number; actor: string; action: string; target_type: string | null; result: string; detail_json: string; tenant: string | null }[]): string {
  return layout(
    "Audit log",
    `<h1>Audit log</h1><p class="lede">Every action the agent or a person took in this account. Entries cannot be edited or removed. <a href="/app/audit.csv">Download CSV</a></p>
<table><tr><th>When (UTC)</th><th>Who</th><th>Action</th><th>Client</th><th>Result</th><th>Detail</th></tr>${events.map((e) => `<tr><td>${new Date(e.at).toISOString().slice(0, 19).replace("T", " ")}</td><td>${h(e.actor.length > 20 ? "user" : e.actor)}</td><td>${h(e.action)}</td><td>${h(e.tenant ?? "")}</td><td>${h(e.result)}</td><td><code>${h(e.detail_json.slice(0, 160))}</code></td></tr>`).join("")}</table>`,
    u,
  );
}

export function billingPage(u: SessionUser, tenantCount: number, enabled: boolean, msg?: string): string {
  const a = u.account;
  const form = (plan: string, label: string) => `<form class="row" method="post" action="/app/billing/checkout">${csrf(u)}<input type="hidden" name="plan" value="${plan}">Tenants <input type="number" name="tenants" min="1" max="2000" value="${Math.max(tenantCount, 10)}" style="width:90px"><button class="btn">${label}</button></form>`;
  return layout(
    "Billing",
    `<h1>Billing</h1><p class="lede">Current plan: <b>${h(a.plan)}</b>, covering ${a.tenant_limit} ${a.tenant_limit === 1 ? "tenant" : "tenants"}. You have ${tenantCount}.</p>${flash(msg, true)}
${enabled ? `<div class="card"><h3>Cutover: $9 per tenant per month, $99 minimum</h3>${form("cutover", "Subscribe by card")}</div><div class="card"><h3>Cutover Pack: $29 per tenant, once</h3>${form("pack", "Pay once by card")}</div>${a.stripe_customer_id ? `<form method="post" action="/app/billing/portal">${csrf(u)}<button class="btn ghost">Manage or cancel</button></form>` : ""}` : `<div class="card">Card payment is not switched on for this server yet.</div>`}${PRICING}`,
    u,
  );
}

export function settingsPage(u: SessionUser, apiKey?: string, msg?: string): string {
  const pending = pendingAlertEmail(u.account.id);
  return layout(
    "Settings",
    `<h1>Settings</h1>${flash(msg)}
<div class="card"><h3>Alerts</h3><form class="row" method="post" action="/app/settings/alerts">${csrf(u)}<input type="email" name="alert_email" value="${h(u.account.alert_email ?? "")}" size="34"><button class="btn small">Save</button></form>${pending ? `<p class="mute">Waiting for ${h(pending)} to confirm. Until then, alerts keep going to the address above.</p>` : ""}</div>
<div class="card"><h3>Upload key</h3><p>For sending bundles from a script: <code>POST /api/uploads</code> with <code>Authorization: Bearer &lt;key&gt;</code> and the bundle as the body.</p>${apiKey ? `<p>New key, shown once: <code>${h(apiKey)}</code></p>` : ""}<form method="post" action="/app/settings/api-key">${csrf(u)}<button class="btn small ghost">Create a new key</button> <span class="mute">This replaces the old one.</span></form></div>
<div class="card"><h3>Data</h3><p>Raw uploads are never stored. SenderSwitch keeps mailbox addresses, daily counts, source IP addresses, subject templates with every word outside a fixed list removed, and recipient domains.</p>
<form class="row" method="post" action="/app/settings/delete">${csrf(u)}<input name="confirm" placeholder="Type DELETE to confirm" autocomplete="off"><button class="btn ghost" style="color:var(--bad);border-color:var(--bad)">Delete this account and all its data</button></form></div>`,
    u,
  );
}

export const sharePage = (title: string, markdown: string) => layout(title, `${md(markdown)}<div class="card"><p>This report was made with SenderSwitch. <a href="/">Run it free on one of your own tenants.</a></p></div>`);

export function confirmPage(token: string, question: string | null, photo: boolean, msg?: string): string {
  const yn = (name: string, label: string) => `<label>${label}</label><div class="row"><label style="font-weight:400;margin:0"><input type="radio" name="${name}" value="yes"> Yes</label><label style="font-weight:400;margin:0"><input type="radio" name="${name}" value="no"> No</label><label style="font-weight:400;margin:0"><input type="radio" name="${name}" value="" checked> Not sure</label></div>`;
  return layout(
    "Confirm this device",
    `<h1>Help us keep your scans and emails working</h1><p class="lede">Your IT provider needs a few details about a device or program that sends email. It takes about two minutes.</p>${flash(msg, true)}
${question ? `<div class="card"><b>What they most need to know:</b> ${h(question)}</div>` : ""}
<form method="post" action="/confirm/${h(token)}" enctype="multipart/form-data">
<label for="device">What is the device or program? <span class="mute">Make and model if you can see them, for example "Ricoh IM C3000".</span></label><input id="device" name="device_text" maxlength="200" size="40">
${yn("static_ip", "Does your office have a fixed (static) internet address? Your internet bill usually says.")}
${yn("external", "Does it email people outside your company?")}
<label for="count">How many copiers, scanners or programs send from the same email address? <span class="mute">Leave blank if you are not sure.</span></label><input id="count" type="number" name="device_count" min="1" max="20">
${photo ? `<label for="photo">A photo of the model label or the settings page <span class="mute">(optional, up to 10 MB). We read the model from it and do not keep the photo.</span></label><input id="photo" type="file" name="photo" accept="image/jpeg,image/png,image/webp">` : ""}
<p><button class="btn">Send</button></p></form>`,
  );
}
export const confirmThanks = () => layout("Thank you", `<h1>Thank you</h1><p class="lede">Your IT provider has what they need. You can close this page.</p>`);
export const notFound = (u: SessionUser | null = null) => layout("Not found", `<h1>Not found</h1><p class="lede">That page does not exist, or the link has expired.</p>`, u);
