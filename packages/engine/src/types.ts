/** Shared types for the SenderSwitch engine. The engine is pure: no I/O, no clock, no database. */

// ---------- input: the bundle ----------

export type SourceName = "transport" | "mailboxes" | "smtp_auth_report" | "sign_ins" | "message_trace" | "email_app_usage";
export interface SourceStatus {
  status: "ok" | "skipped" | "failed";
  reason?: string;
}

export interface BundleMailbox {
  address: string;
  display_name?: string | null;
  type?: string | null;
  /** Per-mailbox override. null means "inherit the tenant setting". */
  smtp_client_auth_disabled?: boolean | null;
}
/** One row per sender, day and auth type, from the SMTP AUTH clients report. */
export interface SmtpAuthRow {
  sender: string;
  day: string; // YYYY-MM-DD
  auth: "basic" | "oauth";
  count: number;
  /** The exported report is a total over a period, not a daily figure: the number of days, ending on `day`, that this row covers. Omit for a daily row. */
  window_days?: number;
}
export interface SignInRow {
  sender: string;
  time: string; // ISO
  ip?: string | null;
  basic: boolean;
  success: boolean;
  /** SMTP reply or Entra failure text, when the sign-in failed. */
  error?: string | null;
}
export interface TraceRow {
  sender: string;
  time: string; // ISO
  recipient: string;
  subject: string;
  status?: string | null;
  from_ip?: string | null;
}

/** What Get-SenderSwitchBundle.ps1 produces, and what a raw report CSV is converted into. */
export interface Bundle {
  schema_version: 1;
  generated_at: string;
  tenant: { id?: string | null; name: string; accepted_domains: string[] };
  sources: Partial<Record<SourceName, SourceStatus>>;
  transport?: { smtp_client_auth_disabled: boolean | null } | null;
  mailboxes: BundleMailbox[];
  smtp_auth: SmtpAuthRow[];
  sign_ins: SignInRow[];
  trace: TraceRow[];
}

// ---------- catalog and deadlines ----------

export type DeviceKind = "mfp" | "scanner" | "app" | "script" | "nas" | "backup" | "other";
export type OauthStatus = "yes" | "no" | "firmware_dependent" | "unknown";

export interface CatalogEntry {
  id: string;
  make: string;
  family: string;
  kind: DeviceKind;
  oauth_status: OauthStatus;
  min_version: string | null;
  notes: string;
  source_urls: string[];
  /** Date the entry was researched from the listed sources. */
  researched_at?: string | null;
  /** Date a person last checked this entry against the vendor's documentation. null until someone has. */
  verified_at: string | null;
}

export interface Deadlines {
  /** First day Microsoft may enforce in a tenant. */
  enforcement_start: string;
  /** Last day a temporary exemption is honoured. */
  exemption_end: string;
  /** Most mailboxes one tenant may exempt. */
  exemption_cap: number;
}

// ---------- evidence ----------

export type EvidenceKind =
  | "subject_token"
  | "attachment_token"
  | "mailbox_name"
  | "ip_site"
  | "recipients"
  | "timing"
  | "human_confirmed"
  | "catalog"
  | "rejected_hypothesis";

export interface Evidence {
  id: string;
  kind: EvidenceKind;
  /** One plain sentence a technician can read. */
  summary: string;
  value: Record<string, unknown>;
}

export type TokenLevel = "model" | "make" | "app" | "generic";
export interface DeviceToken {
  level: TokenLevel;
  kind: DeviceKind;
  make: string | null;
  family: string | null;
  model: string | null;
  catalogId: string | null;
  /** The text that matched. */
  text: string;
}

export type StaticIp = "unknown" | "likely" | "confirmed" | "no";
export type TimingProfile = "business_hours" | "fixed_interval" | "nightly" | "sparse" | "unknown";

/** Facts a person supplied through the "Confirm this device" form and an MSP user accepted. */
export interface ConfirmedFacts {
  make?: string | null;
  model?: string | null;
  firmware?: string | null;
  kind?: DeviceKind | null;
  static_ip?: boolean | null;
  external_recipients?: boolean | null;
  /** How many devices or programs send from this mailbox, as answered by a person. */
  device_count?: number | null;
  /** The devices recorded one by one when a mailbox is shared. */
  devices?: RecordedDevice[];
}

export interface RecordedDevice {
  id: string;
  make: string;
  model: string;
  firmware?: string | null;
  kind?: DeviceKind | null;
  /** Day a technician marked this one device as moved (YYYY-MM-DD). */
  done_day?: string | null;
}

/** Whether more than one device sends from the mailbox. */
export interface SharedMailbox {
  state: "no" | "possible" | "yes";
  /** One sentence, free of client details, or "" when the state is "no". */
  reason: string;
  /** The total a person confirmed, or null when nobody has. */
  total: number | null;
  /** Devices identified so far, and how many of those are marked as moved. */
  known: number;
  done: number;
  /** True when the total is confirmed, every device is identified and every one is marked as moved. */
  all_done: boolean;
}

// ---------- hypotheses and plans ----------

export type Band = "high" | "medium" | "low";

/** What a matcher (rules or the LLM) proposes. It never carries a confidence band. */
export interface ProposedHypothesis {
  kind: DeviceKind;
  make: string | null;
  model_family: string | null;
  model: string | null;
  role: string;
  cited_evidence_ids: string[];
  missing_facts: string[];
}

export interface Hypothesis extends ProposedHypothesis {
  rank: number;
  confidence: Band;
  catalog_id: string | null;
  source: "rules" | "llm";
  /** Why the scorer chose this band. */
  confidence_reason: string;
}

export type Route = "oauth" | "connector_relay" | "hve" | "third_party_relay" | "graph" | "decommission";

export interface FixPlan {
  /** null when a gate is unknown and no route can be asserted yet. */
  route: Route | null;
  /** Shown as the likely alternative while the plan is blocked. */
  fallback_route: Route | null;
  blocked_on: string[];
  rationale: string;
  steps: string[];
  client_note: string;
  gates: { oauth: OauthStatus | "not_applicable"; static_ip: StaticIp; external_recipients: boolean | null };
}

export interface DailyObservation {
  day: string;
  basic: number;
  oauth: number;
  failures: number;
  fail_codes: string[];
  ips: string[];
  /** 1 for a daily figure. More when the counts are a total for the period ending on `day`. */
  window_days: number;
}

export interface DeviceResult {
  hypothesis: Hypothesis;
  plan: FixPlan;
  /** Set for a device a person recorded. Null for one found in the evidence. */
  device_id: string | null;
  done_day: string | null;
}

export type VerificationOutcome = "clear" | "still_basic" | "failures" | "quiet" | "pending";

export interface SenderResult {
  address: string;
  display_name: string | null;
  basic_total: number;
  oauth_total: number;
  basic_last_30d: number;
  first_seen: string | null;
  last_basic_day: string | null;
  observations: DailyObservation[];
  evidence: Evidence[];
  /** Usually one. More when several devices share the mailbox. */
  devices: DeviceResult[];
  /** True when the mailbox is shared by more than one device and should be split. */
  split_recommended: boolean;
  shared: SharedMailbox;
  /** The single most useful missing fact, or null when nothing is missing. */
  needs_fact: string | null;
  /** True when an LLM step was skipped (spend cap, no key) and only rules were used. */
  awaiting_analysis: boolean;
  /** True when the LLM answer could not be used and a person should look. */
  needs_review: boolean;
  smtp_auth_disabled: boolean | null;
  verification: { outcome: VerificationOutcome; detail: string } | null;
  /** Set when a follow-up check disproved the earlier fix. The caller stores it as a rejected hypothesis. */
  reopened: { kind: DeviceKind; make: string | null; model: string | null; route: Route | null; /** The mailbox is shared, so no single device was disproved. */ shared?: true } | null;
}

export interface ExemptionCandidate {
  address: string;
  rank: number;
  score: number;
  reason: string;
  included: boolean;
  excluded_reason: string | null;
}

export type AlertKind = "new_sender" | "failure_burst" | "reopened" | "enforcement_detected" | "exemption_expiring";
export interface EngineAlert {
  kind: AlertKind;
  severity: "info" | "warning" | "urgent";
  address: string | null;
  message: string;
}

export interface TenantAnalysis {
  tenant: { id: string | null; name: string; accepted_domains: string[] };
  generated_at: string;
  sources: Partial<Record<SourceName, SourceStatus>>;
  /** Plain instructions for each source that is missing, so the user knows how to supply it. */
  source_notes: string[];
  enforcement: "unknown" | "not_yet" | "enforced";
  tenant_auth_disabled: boolean | null;
  senders: SenderResult[];
  already_oauth: number;
  exemptions: ExemptionCandidate[];
  alerts: EngineAlert[];
}

// ---------- state carried between runs ----------

export interface PriorSender {
  status: "found" | "planned" | "in_progress" | "verified_clear" | "exempted" | "done" | "needs_review";
  /** Day the technician marked the fix applied (YYYY-MM-DD), if they have. */
  applied_day: string | null;
  confirmed: ConfirmedFacts | null;
  /** Hypotheses already tried and disproved by a follow-up check. */
  rejected: { make: string | null; model: string | null; kind: DeviceKind; route: Route | null }[];
}

export interface MatchInput {
  address_label: string;
  evidence: Evidence[];
  /** What the rules found, for the model to confirm, refine or replace. */
  rule_hypotheses: ProposedHypothesis[];
  /** Why the previous answer for this sender was unusable, on a retry. */
  previous_error?: string;
}
/** The LLM step. Returns 1 to 3 ranked hypotheses, or throws. */
export type Matcher = (input: MatchInput) => Promise<ProposedHypothesis[]>;
