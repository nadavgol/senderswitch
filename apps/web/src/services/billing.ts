/** Stripe: Checkout for the two paid plans, the Customer Portal, and webhooks. Plain HTTPS, no SDK. */
import { clock } from "../clock.ts";
import { config } from "../config.ts";
import { hmacHex, safeEqual } from "../crypto.ts";
import { one, run } from "../db.ts";
import { audit, type Account } from "./accounts.ts";

export const billingEnabled = () => Boolean(config.stripe.secretKey);
let stripeFetch: typeof fetch = (...a) => fetch(...a);
export function setStripeFetch(f: typeof fetch) {
  stripeFetch = f;
}

export function verifyStripeSignature(payload: string, header: string | null, secret: string, now = clock.now()) {
  if (!header) throw new Error("Missing Stripe-Signature");
  const t = Number(/(?:^|,)t=(\d+)/.exec(header)?.[1]);
  const sigs = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  if (!t || !sigs.length) throw new Error("Invalid Stripe-Signature");
  const expected = hmacHex(secret, `${t}.${payload}`);
  if (!sigs.some((s) => safeEqual(s, expected))) throw new Error("Invalid Stripe-Signature");
  if (Math.abs(now / 1000 - t) > 300) throw new Error("Stripe signature outside tolerance");
}
export function signStripePayload(payload: string, secret: string, now = clock.now()) {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${hmacHex(secret, `${t}.${payload}`)}`;
}

async function stripe(path: string, params: Record<string, string | number | undefined>): Promise<any> {
  const body = Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
  const res = await stripeFetch(`https://api.stripe.com/v1${path}`, { method: "POST", headers: { Authorization: `Bearer ${config.stripe.secretKey}`, "Content-Type": "application/x-www-form-urlencoded" }, body });
  const data = (await res.json()) as any;
  if (!res.ok) throw new Error(data?.error?.message ?? `Stripe ${res.status}`);
  return data;
}

/**
 * Cutover: $9 per tenant per month with a $99 minimum, so the quantity is never below 11.
 * Pack: $29 one-off per tenant.
 */
export async function checkout(account: Account, plan: "cutover" | "pack", tenants: number, email: string): Promise<string> {
  const price = plan === "cutover" ? config.stripe.priceCutover : config.stripe.pricePack;
  if (!billingEnabled() || !price) throw new Error("Billing is not configured on this server yet.");
  const wanted = Math.min(2000, Math.max(1, Math.floor(tenants) || 1));
  const quantity = plan === "cutover" ? Math.max(config.cutoverMinTenants, wanted) : wanted;
  const s = await stripe("/checkout/sessions", {
    mode: plan === "cutover" ? "subscription" : "payment",
    "line_items[0][price]": price,
    "line_items[0][quantity]": quantity,
    client_reference_id: account.id,
    customer: account.stripe_customer_id ?? undefined,
    customer_email: account.stripe_customer_id ? undefined : email,
    customer_creation: plan === "pack" && !account.stripe_customer_id ? "always" : undefined,
    "metadata[account_id]": account.id,
    "metadata[plan]": plan,
    "metadata[tenants]": wanted,
    // Stripe copies these to the charge, which is how a refund is matched back to a pack.
    ...(plan === "pack" ? { "payment_intent_data[metadata][account_id]": account.id, "payment_intent_data[metadata][plan]": plan, "payment_intent_data[metadata][tenants]": wanted } : {}),
    success_url: `${config.appUrl}/app?paid=1`,
    cancel_url: `${config.appUrl}/app/billing`,
  });
  audit(account.id, "system", "billing.checkout_started", { detail: { plan, tenants: wanted } });
  return s.url as string;
}

export async function portalUrl(account: Account): Promise<string> {
  if (!account.stripe_customer_id) throw new Error("No billing account yet. Choose a plan first.");
  return (await stripe("/billing_portal/sessions", { customer: account.stripe_customer_id, return_url: `${config.appUrl}/app/billing` })).url as string;
}

export function handleStripeWebhook(raw: string, signature: string | null): string {
  verifyStripeSignature(raw, signature, config.stripe.webhookSecret);
  const event = JSON.parse(raw) as { id: string; type: string; data: { object: any } };
  if (Number(run("INSERT OR IGNORE INTO processed_events (provider, event_id, at) VALUES ('stripe', ?, ?)", event.id, clock.now()).changes) !== 1) return "duplicate";
  const o = event.data.object;
  // A completed checkout is not always a paid one: bank debits and similar methods settle days later,
  // and Stripe then sends async_payment_succeeded or async_payment_failed.
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const accountId = o.metadata?.account_id ?? o.client_reference_id;
    const plan = o.metadata?.plan === "pack" ? "pack" : "cutover";
    const tenants = Math.max(1, Number(o.metadata?.tenants) || 1);
    if (!accountId || !one("SELECT 1 FROM accounts WHERE id = ?", accountId)) return "unknown account";
    if (o.payment_status !== "paid" && o.payment_status !== "no_payment_required") {
      audit(accountId, "stripe", "billing.awaiting_payment", { detail: { plan, tenants } });
      return "awaiting payment";
    }
    // A pack adds tenants to whatever the account already has. A subscription sets the number.
    run(
      "UPDATE accounts SET plan = ?, tenant_limit = CASE WHEN ? = 'pack' AND plan = 'pack' THEN tenant_limit + ? ELSE MAX(?, ?) END, stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE id = ?",
      plan,
      plan,
      tenants,
      tenants,
      plan === "cutover" ? config.cutoverMinTenants : 1,
      o.customer ?? null,
      o.subscription ?? null,
      accountId,
    );
    audit(accountId, "stripe", "billing.plan_changed", { detail: { plan, tenants } });
    return "upgraded";
  }
  if (event.type === "checkout.session.async_payment_failed") {
    const accountId = o.metadata?.account_id ?? o.client_reference_id;
    if (!accountId || !one("SELECT 1 FROM accounts WHERE id = ?", accountId)) return "unknown account";
    audit(accountId, "stripe", "billing.payment_failed", { result: "failed" });
    return "payment failed";
  }
  // `refunded` is true only when the whole charge went back. A subscription refund carries no pack
  // metadata: access there ends when the subscription is cancelled.
  if (event.type === "charge.refunded" && o.refunded === true && o.metadata?.plan === "pack") {
    const acct = one<{ id: string; plan: string; tenant_limit: number }>("SELECT id, plan, tenant_limit FROM accounts WHERE id = ?", String(o.metadata.account_id ?? ""));
    if (!acct) return "unknown account";
    if (acct.plan !== "pack") return "ignored";
    const left = acct.tenant_limit - Math.max(1, Number(o.metadata.tenants) || 1);
    if (left > 0) run("UPDATE accounts SET tenant_limit = ? WHERE id = ?", left, acct.id);
    else run("UPDATE accounts SET plan = 'free', tenant_limit = ? WHERE id = ?", config.free.tenants, acct.id);
    audit(acct.id, "stripe", "billing.refunded", { detail: { plan: left > 0 ? "pack" : "free", tenants: Math.max(left, config.free.tenants) } });
    return "refunded";
  }
  if (event.type === "customer.subscription.deleted") {
    const acct = one<{ id: string }>("SELECT id FROM accounts WHERE stripe_subscription_id = ?", o.id);
    if (!acct) return "unknown subscription";
    run("UPDATE accounts SET plan = 'free', tenant_limit = ?, stripe_subscription_id = NULL WHERE id = ?", config.free.tenants, acct.id);
    audit(acct.id, "stripe", "billing.plan_changed", { detail: { plan: "free" } });
    return "downgraded";
  }
  return "ignored";
}
