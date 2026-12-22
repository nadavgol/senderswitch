/**
 * The fix decision: rules only. A language model may explain a route but never chooses one.
 * Hard gates:
 *  - connector relay needs a static IP a person has confirmed (a heuristic "likely" is not enough);
 *  - HVE needs every recipient domain to be one of the tenant's own;
 *  - OAuth needs the catalog to say the device or app supports it.
 * When a gate is unknown the plan is blocked on that one fact and no route is asserted.
 */
import type { SenderFacts } from "./evidence.ts";
import type { CatalogEntry, Hypothesis, OauthStatus, Route, StaticIp } from "./types.ts";

export interface Activity {
  basic_total: number;
  basic_last_30d: number;
  last_basic_day: string | null;
  /** Days between the last Basic-auth send and the day the data was collected. */
  days_since_last_basic: number | null;
  /** True when every send falls in the last or first few days of a month. */
  seasonal: boolean;
}

export interface Decision {
  route: Route | null;
  fallback_route: Route | null;
  blocked_on: string[];
  gates: { oauth: OauthStatus | "not_applicable"; static_ip: StaticIp; external_recipients: boolean | null };
  /** Short machine reason the runbook writer turns into prose. */
  why: string;
}

/** The route to use when OAuth is not possible, or null plus the fact that would decide it. */
function withoutOauth(facts: SenderFacts): { route: Route | null; fallback: Route | null; blocked: string[]; why: string } {
  const site = facts.ips.length === 1 ? ` at ${facts.ips[0]}` : "";
  if (facts.externalRecipients === null) {
    return { route: null, fallback: null, blocked: ["Does it email people outside the company, or only staff?"], why: "It is not known whether this sender emails outside recipients, and that decides between High Volume Email and a relay." };
  }
  if (facts.externalRecipients === false) {
    return { route: "hve", fallback: null, blocked: [], why: "It only emails the organisation's own domains, so High Volume Email fits and needs no fixed IP address." };
  }
  if (facts.staticIp === "confirmed") {
    return { route: "connector_relay", fallback: null, blocked: [], why: "It emails outside recipients and the site has a confirmed fixed IP address, so an IP-restricted Exchange connector can relay for it." };
  }
  if (facts.staticIp === "no") {
    return { route: "third_party_relay", fallback: null, blocked: [], why: "It emails outside recipients and the site has no fixed IP address, so an Exchange connector cannot be locked to it." };
  }
  return {
    route: null,
    fallback: "third_party_relay",
    blocked: [`Does the site${site} have a fixed (static) public IP address? The internet provider's bill or the router's WAN page will say.`],
    why:
      facts.staticIp === "likely"
        ? "It emails outside recipients. The same IP address was seen throughout, which suggests a fixed address, but a connector must not be built on a guess."
        : "It emails outside recipients, and it is not known whether the site has a fixed IP address.",
  };
}

export function decide(h: Hypothesis, facts: SenderFacts, entry: CatalogEntry | null, activity: Activity): Decision {
  const gates: Decision["gates"] = { oauth: entry?.oauth_status ?? "unknown", static_ip: facts.staticIp, external_recipients: facts.externalRecipients };

  if (activity.basic_total > 0 && activity.basic_last_30d === 0 && (activity.days_since_last_basic ?? 0) >= 30 && !activity.seasonal) {
    return { route: "decommission", fallback_route: null, blocked_on: [], gates, why: `Nothing has been sent with a password for ${activity.days_since_last_basic} days and the earlier sends do not follow a month-end pattern.` };
  }

  if (h.kind === "script") {
    return { route: "graph", fallback_route: null, blocked_on: [], gates: { ...gates, oauth: "not_applicable" }, why: "This is in-house code or a scheduled job, so it should stop using SMTP and call Microsoft Graph with its own app registration." };
  }

  if (h.kind === "other" && !entry) {
    return { route: null, fallback_route: null, blocked_on: [h.missing_facts[0] ?? "What sends email from this mailbox?"], gates, why: "Nothing identifies what is sending, so no fix can be chosen yet." };
  }

  const name = [h.make, h.model].filter(Boolean).join(" ") || "the device";
  if (gates.oauth === "yes" || gates.oauth === "firmware_dependent") {
    return {
      route: "oauth",
      fallback_route: null,
      blocked_on: [],
      gates,
      why:
        gates.oauth === "yes"
          ? `${entry!.make} ${entry!.family} supports OAuth 2.0 for Microsoft 365.`
          : `${entry!.make} ${entry!.family} supports OAuth 2.0 for Microsoft 365 on some firmware${entry!.min_version ? ` (${entry!.min_version} or later)` : ""}. Check the version before changing anything.`,
    };
  }

  const alt = withoutOauth(facts);
  if (gates.oauth === "unknown") {
    const question = !h.make
      ? (h.missing_facts[0] ?? "What make and model is the device?")
      : !h.model && h.kind !== "app" && h.kind !== "nas" && h.kind !== "backup"
        ? (h.missing_facts[0] ?? `What model is the ${h.make} device?`)
        : `Does ${name} support OAuth 2.0 (Microsoft 365 modern authentication) for sending email? Check the vendor's documentation for the firmware in use.`;
    return {
      route: null,
      fallback_route: alt.route ?? alt.fallback,
      blocked_on: [question, ...alt.blocked],
      gates,
      why: `It is not established whether ${name} can use OAuth, so the first choice cannot be confirmed.`,
    };
  }

  // OAuth is not possible on this device or app.
  return { route: alt.route, fallback_route: alt.fallback, blocked_on: alt.blocked, gates, why: `${name} cannot use OAuth for sending. ${alt.why}` };
}
