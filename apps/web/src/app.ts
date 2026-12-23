/** Routes. Everything under /app needs a session; every lookup there is scoped to the session's account. */
import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { secureHeaders } from "hono/secure-headers";
import { CATALOG, clientEmail, exemptionBlock, runbookMarkdown, type ConfirmedFacts, type TenantAnalysis } from "../../../packages/engine/src/index.ts";
import { config } from "./config.ts";
import { all, one } from "./db.ts";
import {
  accountForApiKey,
  audit,
  consumeAlertConfirm,
  consumeMagicLink,
  createAlertConfirm,
  createMagicLink,
  daysUntil,
  deadlines,
  deleteAccount,
  logout,
  normEmail,
  rateLimit,
  rotateApiKey,
  sendEmail,
  sessionUser,
  setAlertEmail,
  setDeadline,
  validEmail,
  type Account,
  type SessionUser,
} from "./services/accounts.ts";
import { billingEnabled, checkout, handleStripeWebhook, portalUrl } from "./services/billing.ts";
import { llmAvailable, readLabel } from "./services/llm.ts";
import { markdownToPdf } from "./services/report.ts";
import {
  confirmationByToken,
  createConfirmLink,
  createShareLink,
  decideConfirmation,
  exemptionView,
  getSender,
  getTenant,
  ingestUpload,
  listSenders,
  listTenants,
  markApplied,
  markExemptionsSubmitted,
  parseAnalysis,
  pendingConfirmations,
  PlanLimit,
  recordFacts,
  revokeShareLinks,
  saveExemptionItem,
  shareByToken,
  submitConfirmation,
  tenantAnalysis,
  updateDevice,
  UserError,
  type TenantRow,
} from "./services/runs.ts";
import * as V from "./views.ts";

const SID = "ssw_sid";
type Env = { Variables: { user: SessionUser } };
type C = Context<Env>;

const MSG: Record<string, string> = {
  applied: "Marked as applied. The follow-up check starts from now: upload fresh data in a few days to confirm it.",
  saved: "Saved.",
  alertcheck: "Check that inbox. Alerts go to the new address once someone opens the link in the email we just sent.",
  submitted: "Recorded. The mailboxes on the list are now marked as exempted.",
  accepted: "Accepted. The plan has been recomputed.",
  rejected: "Rejected. Nothing was changed.",
  facts: "Saved. The plan has been recomputed.",
  paid: "Thank you. Your plan switches on as soon as Stripe confirms the payment, usually within a minute.",
  analysed: "Analysis finished.",
};
const str = (v: unknown) => (typeof v === "string" ? v : "");
const yn = (v: unknown): boolean | undefined => (v === "yes" ? true : v === "no" ? false : undefined);
const count = (v: unknown): number | undefined => (str(v).trim() ? Number(str(v).trim()) : undefined);
const validCount = (n: number | undefined) => (n !== undefined && Number.isInteger(n) && n >= 1 && n <= 20 ? n : null);
const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return `"${s.replace(/"/g, '""')}"`;
};
function imageType(b: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** The runbook's exemption section follows the technician's edits, not just the ranking. */
async function analysisWithEdits(account: Account, tenant: TenantRow): Promise<TenantAnalysis> {
  const a = await tenantAnalysis(account, tenant);
  const view = await exemptionView(account, tenant);
  return { ...a, exemptions: view.items.map((i) => ({ address: i.address, rank: i.rank, reason: i.reason, included: i.included, excluded_reason: i.excluded_reason })) as TenantAnalysis["exemptions"] };
}

export function createApp() {
  const app = new Hono<Env>();

  app.use(
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], styleSrc: ["'unsafe-inline'"], imgSrc: ["'self'", "data:"], formAction: ["'self'", "https://checkout.stripe.com", "https://billing.stripe.com"], baseUri: ["'none'"], frameAncestors: ["'none'"] },
      referrerPolicy: "no-referrer", // share, confirm and sign-in links carry tokens in the path
    }),
  );
  app.use(bodyLimit({ maxSize: config.maxUploadBytes, onError: (c) => c.text("That file is too large.", 413) }));

  // A browser always sends Origin on a cross-site POST. Refuse any that is not ours.
  app.use(async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin && origin !== "null") {
        const ok = (() => {
          try {
            const host = new URL(origin).host;
            return host === new URL(config.appUrl).host || host === c.req.header("host");
          } catch {
            return false;
          }
        })();
        if (!ok) return c.text("Cross-site request refused.", 403);
      } else if (origin === "null") return c.text("Cross-site request refused.", 403);
    }
    await next();
  });

  app.onError((e, c) => {
    if (e instanceof UserError) return c.html(V.layout("Something to fix", `<h1>That did not work</h1><div class="flash bad">${V.h(e.message)}</div><p><a href="/app">Back to clients</a></p>`, c.get("user") ?? null), 400);
    console.error(`[senderswitch] ${c.req.method} ${c.req.path}: ${(e as Error).stack ?? e}`);
    return c.html(V.layout("Error", `<h1>Something went wrong</h1><p class="lede">The error has been logged. Nothing was changed.</p>`, null), 500);
  });
  app.notFound((c) => c.html(V.notFound(sessionUser(getCookie(c, SID))), 404));

  // ---------- public ----------

  app.get("/healthz", (c) => {
    one("SELECT 1 AS ok");
    return c.json({ ok: true, catalog: CATALOG.length, llm: llmAvailable(), billing: billingEnabled() });
  });
  app.get("/", (c) => {
    const dl = deadlines();
    return c.html(V.landing(dl, daysUntil(dl.enforcement_start)));
  });
  app.get("/robots.txt", (c) => c.text(`User-agent: *\nDisallow: /app\nDisallow: /share\nDisallow: /confirm\nDisallow: /auth\nSitemap: ${config.appUrl}/sitemap.xml\n`));
  app.get("/sitemap.xml", (c) => {
    const makes = [...new Set(CATALOG.filter((e) => e.kind === "mfp").map((e) => e.make.toLowerCase().replace(/[^a-z]+/g, "-")))];
    const urls = ["", ...Object.keys(V.SEO).map((k) => `/${k}`), ...makes.map((m) => `/copiers/${m}`)];
    return c.body(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${config.appUrl}${u}</loc></url>`).join("")}</urlset>`, 200, { "Content-Type": "application/xml" });
  });
  for (const key of Object.keys(V.SEO)) app.get(`/${key}`, (c) => c.html(V.seoPage(key)!));
  app.get("/copiers/:make", (c) => {
    const page = V.copierPage(c.req.param("make"));
    return page ? c.html(page) : c.html(V.notFound(), 404);
  });
  app.get("/script/Get-SenderSwitchBundle.ps1", (c) => c.body(readFileSync(new URL("../../../script/Get-SenderSwitchBundle.ps1", import.meta.url), "utf8"), 200, { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": 'attachment; filename="Get-SenderSwitchBundle.ps1"' }));

  app.get("/login", (c) => (sessionUser(getCookie(c, SID)) ? c.redirect("/app") : c.html(V.loginPage())));
  app.post("/login", async (c) => {
    const email = normEmail(str((await c.req.parseBody()).email));
    if (!validEmail(email)) return c.html(V.loginPage("Enter a valid email address.", true), 400);
    if (!rateLimit(`login:${email}`, 5, 15 * 60_000)) return c.html(V.loginPage("Too many sign-in links requested for that address. Try again in 15 minutes.", true), 429);
    const link = createMagicLink(email);
    await sendEmail(email, "Your SenderSwitch sign-in link", `Open this link to sign in. It works once and expires in 15 minutes.\n\n${link}\n\nIf you did not ask for it, ignore this email.`);
    // Without an email provider (local use) the link is shown on the page. Never in production.
    const dev = !config.production && !config.email.resendKey ? `<div class="card"><b>Local mode:</b> no email provider is configured, so here is the link. <a href="${V.h(link)}">Sign in</a></div>` : "";
    return c.html(V.layout("Check your email", `<h1>Check your email</h1><p class="lede">If that address can sign in, a link is on its way. It works once and expires in 15 minutes.</p>${dev}`));
  });
  // The link opens a page with a button, so a mail scanner that follows links cannot use up the token.
  app.get("/auth/verify", (c) => c.html(V.layout("Sign in", `<h1>Sign in to SenderSwitch</h1><form method="post" action="/auth/verify"><input type="hidden" name="token" value="${V.h(c.req.query("token") ?? "")}"><button class="btn">Continue</button></form>`)));
  app.post("/auth/verify", async (c) => {
    const sid = consumeMagicLink(str((await c.req.parseBody()).token));
    if (!sid) return c.html(V.loginPage("That link has expired or was already used. Request a new one.", true), 400);
    logout(getCookie(c, SID));
    setCookie(c, SID, sid, { httpOnly: true, secure: config.production, sameSite: "Lax", path: "/", maxAge: 30 * 86400 });
    return c.redirect("/app");
  });
  app.get("/alerts/verify", (c) => c.html(V.layout("Confirm alerts", `<h1>Receive SenderSwitch alerts at this address?</h1><form method="post" action="/alerts/verify"><input type="hidden" name="token" value="${V.h(c.req.query("token") ?? "")}"><button class="btn">Yes, send alerts here</button></form>`)));
  app.post("/alerts/verify", async (c) =>
    consumeAlertConfirm(str((await c.req.parseBody()).token))
      ? c.html(V.layout("Confirmed", `<h1>Confirmed</h1><p class="lede">SenderSwitch alerts will be sent to this address.</p>`))
      : c.html(V.layout("Link expired", `<h1>That link has expired or was already used</h1><p class="lede">Ask for a new one from the SenderSwitch settings page.</p>`), 400),
  );
  app.post("/logout", async (c) => {
    const u = sessionUser(getCookie(c, SID));
    if (u && str((await c.req.parseBody()).csrf) === u.csrf) {
      logout(getCookie(c, SID));
      deleteCookie(c, SID, { path: "/" });
    }
    return c.redirect("/");
  });

  app.get("/share/:token", async (c) => {
    const s = shareByToken(c.req.param("token"));
    if (!s) return c.html(V.notFound(), 404);
    const a = await analysisWithEdits(s.account, s.tenant);
    c.header("X-Robots-Tag", "noindex");
    return c.html(V.sharePage(s.redacted ? "SMTP AUTH cutover report" : `SMTP AUTH cutover: ${s.tenant.display_name}`, runbookMarkdown(a, deadlines(), { redact: s.redacted })));
  });

  app.get("/confirm/:token", (c) => {
    const conf = confirmationByToken(c.req.param("token"));
    c.header("X-Robots-Tag", "noindex");
    return conf ? c.html(V.confirmPage(c.req.param("token"), conf.question, llmAvailable())) : c.html(V.notFound(), 404);
  });
  app.post("/confirm/:token", async (c) => {
    const token = c.req.param("token");
    const conf = confirmationByToken(token);
    if (!conf) return c.html(V.notFound(), 404);
    if (!rateLimit(`confirm:${conf.id}`, 6, 3_600_000)) return c.html(V.confirmPage(token, conf.question, false, "Too many attempts on this link. Try again in an hour."), 429);
    const f = await c.req.parseBody();
    let extracted: { make: string | null; model: string | null; firmware: string | null } | null = null;
    const photo = f.photo;
    if (photo instanceof File && photo.size > 0) {
      if (photo.size > 10 * 1024 * 1024) return c.html(V.confirmPage(token, conf.question, llmAvailable(), "That photo is larger than 10 MB. Send a smaller one, or just type the model."), 400);
      const buf = Buffer.from(await photo.arrayBuffer());
      const type = imageType(buf);
      if (!type) return c.html(V.confirmPage(token, conf.question, llmAvailable(), "That file is not a JPEG, PNG or WebP photo."), 400);
      // The photo is read in memory and never written anywhere. Only what was read from it is kept.
      const r = await readLabel(conf.account_id, buf, type);
      if (r?.readable) extracted = { make: r.make?.slice(0, 80) ?? null, model: r.model?.slice(0, 80) ?? null, firmware: r.firmware?.slice(0, 80) ?? null };
    }
    submitConfirmation(conf, { device_text: str(f.device_text).trim().slice(0, 200), static_ip: yn(f.static_ip) ?? null, external_recipients: yn(f.external) ?? null, device_count: validCount(count(f.device_count)), extracted });
    return c.html(V.confirmThanks());
  });

  app.post("/webhooks/stripe", async (c) => {
    if (!config.stripe.webhookSecret) return c.text("billing is not configured", 503);
    try {
      return c.text(handleStripeWebhook(await c.req.text(), c.req.header("stripe-signature") ?? null));
    } catch (e) {
      return c.text((e as Error).message, 400);
    }
  });

  app.post("/api/uploads", async (c) => {
    const account = accountForApiKey(/^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1]);
    if (!account) return c.json({ error: "Invalid or missing upload key." }, 401);
    if (!rateLimit(`api:${account.id}`, 120, 3_600_000)) return c.json({ error: "Too many uploads this hour." }, 429);
    try {
      const r = await ingestUpload(account, "api", { filename: "upload", text: await c.req.text(), tenantName: c.req.query("tenant_name"), periodDays: Number(c.req.query("period_days")) || undefined });
      return c.json({ ...r, url: `${config.appUrl}/app/tenants/${r.tenantId}` });
    } catch (e) {
      if (e instanceof PlanLimit) return c.json({ error: e.message }, 402);
      if (e instanceof UserError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  // ---------- signed-in app ----------

  app.use("/app/*", async (c, next) => {
    const u = sessionUser(getCookie(c, SID));
    if (!u) return c.redirect("/login");
    c.set("user", u);
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      if (u.role === "viewer") return c.text("Your role is read-only.", 403);
      const sent = c.req.header("x-csrf-token") ?? str((await c.req.parseBody().catch(() => ({}) as Record<string, unknown>)).csrf);
      if (sent !== u.csrf) return c.text("Your session has expired. Go back, reload the page and try again.", 403);
    }
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("/app", async (c, next) => {
    const u = sessionUser(getCookie(c, SID));
    if (!u) return c.redirect("/login");
    c.set("user", u);
    c.header("Cache-Control", "no-store");
    await next();
  });

  const tenantOr404 = (c: C) => getTenant(c.get("user").account.id, c.req.param("id") ?? "");
  // An id that is not in this account gets the same 404 as one that does not exist, and is logged.
  const missing = (c: C) => {
    const u = c.get("user");
    audit(u.account.id, u.id, "access.not_found", { detail: { method: c.req.method, path: c.req.path.slice(0, 120) }, result: "failed" });
    return c.html(V.notFound(u), 404);
  };

  app.get("/app", (c) => {
    const u = c.get("user");
    const dl = deadlines();
    const alerts = all<{ message: string; severity: string; created_at: number }>("SELECT message, severity, created_at FROM alerts WHERE account_id = ? ORDER BY created_at DESC LIMIT 8", u.account.id);
    return c.html(V.homePage(u, listTenants(u.account.id), dl, daysUntil(dl.enforcement_start), alerts, c.req.query("paid") ? MSG.paid : undefined));
  });

  app.get("/app/upload", (c) => c.html(V.uploadPage(c.get("user"), listTenants(c.get("user").account.id))));
  app.post("/app/upload", async (c) => {
    const u = c.get("user");
    const f = await c.req.parseBody();
    const file = f.file;
    try {
      if (!(file instanceof File) || !file.size) throw new UserError("Choose a file to upload.");
      const r = await ingestUpload(u.account, u.id, { filename: file.name, text: await file.text(), tenantName: str(f.tenant_name), periodDays: Number(str(f.period_days)) || undefined, tenantId: str(f.tenant_id) || undefined });
      return c.redirect(`/app/tenants/${r.tenantId}?m=analysed`);
    } catch (e) {
      if (e instanceof UserError) return c.html(V.uploadPage(u, listTenants(u.account.id), e.message, e instanceof PlanLimit), e instanceof PlanLimit ? 402 : 400);
      throw e;
    }
  });

  app.get("/app/tenants/:id", (c) => {
    const u = c.get("user");
    const t = tenantOr404(c);
    if (!t) return missing(c);
    const senders = listSenders(u.account.id, t.id).map((row) => ({ row, a: parseAnalysis(row) })).filter((s) => s.a.address);
    const order = { found: 0, needs_review: 0, planned: 1, exempted: 2, in_progress: 3, verified_clear: 4, done: 4 } as Record<string, number>;
    senders.sort((x, y) => (order[x.row.status] ?? 0) - (order[y.row.status] ?? 0) || y.a.basic_last_30d - x.a.basic_last_30d);
    const notes = ((JSON.parse(t.summary_json) as { source_notes?: string[] }).source_notes ?? []).slice(0, 8);
    return c.html(V.tenantPage(u, t, senders, notes, deadlines(), MSG[c.req.query("m") ?? ""]));
  });
  app.get("/app/tenants/:id/runbook.md", async (c) => {
    const t = tenantOr404(c);
    if (!t) return missing(c);
    audit(c.get("user").account.id, c.get("user").id, "export.runbook", { tenantId: t.id, detail: { format: "md" } });
    return c.body(runbookMarkdown(await analysisWithEdits(c.get("user").account, t), deadlines()), 200, { "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": 'attachment; filename="smtp-auth-runbook.md"' });
  });
  app.get("/app/tenants/:id/runbook.pdf", async (c) => {
    const t = tenantOr404(c);
    if (!t) return missing(c);
    audit(c.get("user").account.id, c.get("user").id, "export.runbook", { tenantId: t.id, detail: { format: "pdf" } });
    const pdf = markdownToPdf(runbookMarkdown(await analysisWithEdits(c.get("user").account, t), deadlines()), `SMTP AUTH cutover runbook: ${t.display_name}`);
    return new Response(new Uint8Array(pdf), { headers: { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="smtp-auth-runbook.pdf"', "Cache-Control": "no-store" } });
  });
  app.get("/app/tenants/:id/client-email", async (c) => {
    const t = tenantOr404(c);
    if (!t) return missing(c);
    const text = clientEmail(await tenantAnalysis(c.get("user").account, t), deadlines());
    return c.html(V.layout("Client email", `<p><a href="/app/tenants/${V.h(t.id)}">${V.h(t.display_name)}</a></p><h1>Email for the client</h1><p class="lede">Plain language, no jargon. Copy it into your own email and edit as you like.</p><pre>${V.h(text)}</pre>`, c.get("user")));
  });
  app.post("/app/tenants/:id/share", async (c) => {
    const u = c.get("user");
    const t = tenantOr404(c);
    if (!t) return missing(c);
    const url = createShareLink(u.account, u.id, t.id, true);
    return c.html(V.layout("Share link", `<p><a href="/app/tenants/${V.h(t.id)}">${V.h(t.display_name)}</a></p><h1>Share link created</h1><p class="lede">Anyone with this link can read the report for 30 days. Mailbox addresses and the client's name are masked. It is shown once.</p><pre>${V.h(url)}</pre><form method="post" action="/app/tenants/${V.h(t.id)}/share/revoke"><input type="hidden" name="csrf" value="${V.h(u.csrf)}"><button class="btn ghost">Revoke all share links for this client</button></form>`, u));
  });
  app.post("/app/tenants/:id/share/revoke", async (c) => {
    const t = tenantOr404(c);
    if (!t) return missing(c);
    revokeShareLinks(c.get("user").account, c.get("user").id, t.id);
    return c.redirect(`/app/tenants/${t.id}?m=saved`);
  });

  app.get("/app/tenants/:id/exemptions", async (c) => {
    const u = c.get("user");
    const t = tenantOr404(c);
    if (!t) return missing(c);
    const dl = deadlines();
    const view = await exemptionView(u.account, t);
    const block = exemptionBlock(view.items.filter((i) => i.included).map((i) => ({ address: i.address, owner: i.owner_name, end: i.target_end_date })), dl);
    return c.html(V.exemptionsPage(u, t, view, block, dl, MSG[c.req.query("m") ?? ""]));
  });
  app.post("/app/tenants/:id/exemptions", async (c) => {
    const u = c.get("user");
    const t = tenantOr404(c);
    if (!t) return missing(c);
    const f = await c.req.parseBody();
    saveExemptionItem(u.account, u.id, t.id, str(f.sender_id), { owner_name: str(f.owner_name), target_end_date: str(f.target_end_date), excluded: str(f.excluded) === "1" });
    return c.redirect(`/app/tenants/${t.id}/exemptions?m=saved`);
  });
  app.post("/app/tenants/:id/exemptions/submitted", async (c) => {
    const u = c.get("user");
    const t = tenantOr404(c);
    if (!t) return missing(c);
    await markExemptionsSubmitted(u.account, u.id, t);
    return c.redirect(`/app/tenants/${t.id}/exemptions?m=submitted`);
  });

  app.get("/app/senders/:id", (c) => {
    const u = c.get("user");
    const s = getSender(u.account.id, c.req.param("id"));
    const t = s && getTenant(u.account.id, s.tenant_id);
    if (!s || !t) return missing(c);
    const timeline = all<{ at: number; actor: string; action: string; detail_json: string }>("SELECT at, actor, action, detail_json FROM audit_events WHERE account_id = ? AND target_id = ? ORDER BY at DESC LIMIT 40", u.account.id, s.id);
    return c.html(V.senderPage(u, t, s, parseAnalysis(s), pendingConfirmations(u.account.id, s.id), timeline, MSG[c.req.query("m") ?? ""]));
  });
  app.post("/app/senders/:id/applied", async (c) => {
    const u = c.get("user");
    markApplied(u.account, u.id, c.req.param("id"), str((await c.req.parseBody()).note));
    return c.redirect(`/app/senders/${c.req.param("id")}?m=applied`);
  });
  const factsFrom = (f: Record<string, unknown>): ConfirmedFacts => ({ make: str(f.make) || undefined, model: str(f.model) || undefined, firmware: str(f.firmware) || undefined, static_ip: yn(f.static_ip), external_recipients: yn(f.external), device_count: count(f.device_count) });
  app.post("/app/senders/:id/facts", async (c) => {
    const u = c.get("user");
    await recordFacts(u.account, u.id, c.req.param("id"), factsFrom(await c.req.parseBody()));
    return c.redirect(`/app/senders/${c.req.param("id")}?m=facts`);
  });
  app.post("/app/senders/:id/devices", async (c) => {
    const u = c.get("user");
    const f = await c.req.parseBody();
    const action = str(f.action);
    if (action !== "done" && action !== "undo" && action !== "remove") throw new UserError("Choose what to do with the device.");
    await updateDevice(u.account, u.id, c.req.param("id"), str(f.device).slice(0, 200), action);
    return c.redirect(`/app/senders/${c.req.param("id")}?m=facts`);
  });
  app.post("/app/senders/:id/confirm-links", async (c) => {
    const u = c.get("user");
    const s = getSender(u.account.id, c.req.param("id"));
    if (!s) return missing(c);
    const url = createConfirmLink(u.account, u.id, s.id);
    return c.html(V.layout("Confirm link", `<p><a href="/app/senders/${V.h(s.id)}">${V.h(s.address)}</a></p><h1>Link created</h1><p class="lede">Send this to the office manager or the copier dealer. It needs no login, works for 14 days and is shown once. What they send comes back to you to accept or reject.</p><pre>${V.h(url)}</pre>`, u));
  });
  app.post("/app/confirmations/:id", async (c) => {
    const u = c.get("user");
    const f = await c.req.parseBody();
    const accept = str(f.decision) === "accept";
    const conf = one<{ sender_id: string }>("SELECT sender_id FROM confirmations WHERE id = ? AND account_id = ?", c.req.param("id"), u.account.id);
    if (!conf) return missing(c);
    await decideConfirmation(u.account, u.id, c.req.param("id"), accept, factsFrom(f));
    return c.redirect(`/app/senders/${conf.sender_id}?m=${accept ? "accepted" : "rejected"}`);
  });

  const auditRows = (accountId: string, limit: number) =>
    all<{ at: number; actor: string; action: string; target_type: string | null; target_id: string | null; result: string; detail_json: string; tenant: string | null }>(
      "SELECT a.at, a.actor, a.action, a.target_type, a.target_id, a.result, a.detail_json, t.display_name AS tenant FROM audit_events a LEFT JOIN tenants t ON t.id = a.tenant_id AND t.account_id = a.account_id WHERE a.account_id = ? ORDER BY a.at DESC LIMIT ?",
      accountId,
      limit,
    );
  app.get("/app/audit", (c) => c.html(V.auditPage(c.get("user"), auditRows(c.get("user").account.id, 300))));
  app.get("/app/audit.csv", (c) => {
    const rows = auditRows(c.get("user").account.id, 100_000);
    const csv = [["time_utc", "actor", "action", "client", "target_type", "target_id", "result", "detail"].join(","), ...rows.map((e) => [new Date(e.at).toISOString(), e.actor, e.action, e.tenant ?? "", e.target_type ?? "", e.target_id ?? "", e.result, e.detail_json].map(csvCell).join(","))].join("\r\n");
    return c.body(csv, 200, { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="senderswitch-audit.csv"' });
  });

  app.get("/app/billing", (c) => c.html(V.billingPage(c.get("user"), listTenants(c.get("user").account.id).length, billingEnabled())));
  app.post("/app/billing/checkout", async (c) => {
    const u = c.get("user");
    const f = await c.req.parseBody();
    try {
      return c.redirect(await checkout(u.account, str(f.plan) === "pack" ? "pack" : "cutover", Number(str(f.tenants)) || 1, u.email), 303);
    } catch (e) {
      return c.html(V.billingPage(u, listTenants(u.account.id).length, billingEnabled(), (e as Error).message), 400);
    }
  });
  app.post("/app/billing/portal", async (c) => {
    const u = c.get("user");
    try {
      return c.redirect(await portalUrl(u.account), 303);
    } catch (e) {
      return c.html(V.billingPage(u, listTenants(u.account.id).length, billingEnabled(), (e as Error).message), 400);
    }
  });

  app.get("/app/settings", (c) => c.html(V.settingsPage(c.get("user"), undefined, MSG[c.req.query("m") ?? ""])));
  app.post("/app/settings/alerts", async (c) => {
    const u = c.get("user");
    const email = normEmail(str((await c.req.parseBody()).alert_email));
    if (email && !validEmail(email)) throw new UserError("Enter a valid email address for alerts.");
    // The user's own address was proved at sign-in. Any other address has to agree first.
    if (!email || email === u.email || email === u.account.alert_email) {
      setAlertEmail(u.account.id, email || null);
      audit(u.account.id, u.id, "settings.alert_email");
      return c.redirect("/app/settings?m=saved");
    }
    if (!rateLimit(`alert-confirm:${u.account.id}`, 5, 3_600_000) || !rateLimit(`alert-confirm-to:${email}`, 3, 86_400_000)) throw new UserError("Too many confirmation emails requested. Try again later.");
    await sendEmail(email, "Confirm this address for SenderSwitch alerts", `Someone asked for SenderSwitch alerts to be sent to this address. Open this link to agree. It expires in 24 hours.\n\n${createAlertConfirm(u.account.id, email)}\n\nIf you did not expect this, ignore this email and nothing will be sent.`, u.account.id);
    audit(u.account.id, u.id, "settings.alert_email_requested");
    return c.redirect("/app/settings?m=alertcheck");
  });
  app.post("/app/settings/api-key", (c) => {
    const u = c.get("user");
    const key = rotateApiKey(u.account.id);
    audit(u.account.id, u.id, "settings.api_key_rotated");
    return c.html(V.settingsPage(u, key));
  });
  app.post("/app/settings/delete", async (c) => {
    const u = c.get("user");
    if (u.role !== "owner") return c.text("Only the account owner can delete the account.", 403);
    if (str((await c.req.parseBody()).confirm) !== "DELETE") throw new UserError("Type DELETE in the box to confirm. Nothing was deleted.");
    deleteAccount(u.account.id);
    deleteCookie(c, SID, { path: "/" });
    return c.html(V.layout("Account deleted", `<h1>Account deleted</h1><p class="lede">The account, its clients, senders, reports and audit log have been removed.</p>`));
  });

  // The dates Microsoft has announced live in a table so they can be corrected without a deploy.
  app.get("/app/admin/deadlines", (c) => {
    const u = c.get("user");
    if (!config.adminEmails.includes(u.email)) return missing(c);
    const rows = all<{ key: string; value: string; source_url: string | null; updated_at: number }>("SELECT * FROM deadline_config ORDER BY key");
    return c.html(V.layout("Deadlines", `<h1>Microsoft's dates</h1><p class="lede">Used on every report and page. Change them here when Microsoft moves them. The enforcement start is an estimate: Microsoft has only said "toward the end of January 2027".</p>${rows.map((r) => `<form class="row card" method="post" action="/app/admin/deadlines"><input type="hidden" name="csrf" value="${V.h(u.csrf)}"><input type="hidden" name="key" value="${V.h(r.key)}"><b>${V.h(r.key)}</b><input name="value" value="${V.h(r.value)}"><input name="source_url" value="${V.h(r.source_url ?? "")}" size="50" placeholder="Source URL"><button class="btn small">Save</button></form>`).join("")}`, u));
  });
  app.post("/app/admin/deadlines", async (c) => {
    const u = c.get("user");
    if (!config.adminEmails.includes(u.email)) return missing(c);
    const f = await c.req.parseBody();
    const key = str(f.key);
    const value = str(f.value).trim();
    const okValue = key === "exemption_cap" ? /^\d{1,3}$/.test(value) : /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
    if (!["enforcement_start", "exemption_end", "exemption_cap"].includes(key) || !okValue) throw new UserError("Dates must look like 2027-03-31 and the cap must be a number.");
    const src = str(f.source_url).trim();
    setDeadline(key as "enforcement_start", value, /^https:\/\//.test(src) ? src.slice(0, 300) : null);
    audit(u.account.id, u.id, "admin.deadline_changed", { detail: { key, value } });
    return c.redirect("/app/admin/deadlines");
  });

  return app;
}
