/** Configuration from the environment. Nothing here is required to run locally. */
const env = process.env;
const bool = (v: string | undefined) => /^(1|true|yes)$/i.test(v ?? "");
const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== undefined && v !== "" ? Number(v) : d);
const production = env.NODE_ENV === "production";
if (production && !env.APP_SECRET) throw new Error("APP_SECRET is required in production.");

export const config = {
  production,
  port: num(env.PORT, 3000),
  appUrl: (env.APP_URL ?? env.RENDER_EXTERNAL_URL ?? `http://localhost:${num(env.PORT, 3000)}`).replace(/\/$/, ""),
  secret: env.APP_SECRET ?? "dev-secret-not-for-production",
  databasePath: env.DATABASE_PATH ?? "data/senderswitch.db",
  adminEmails: (env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  maxUploadBytes: num(env.MAX_UPLOAD_MB, 25) * 1024 * 1024,
  llm: {
    /** The Anthropic SDK also accepts an `ant auth login` profile, so "enabled" is its own switch. */
    enabled: bool(env.LLM_ENABLED) || Boolean(env.ANTHROPIC_API_KEY),
    killSwitch: bool(env.LLM_DISABLED),
    matchModel: env.LLM_MATCH_MODEL ?? "claude-sonnet-5-5",
    visionModel: env.LLM_VISION_MODEL ?? "claude-sonnet-5-5",
    runTokenCap: num(env.LLM_RUN_TOKEN_CAP, 60_000),
    runCallCap: num(env.LLM_RUN_CALL_CAP, 60),
    runFailureCap: num(env.LLM_RUN_FAILURE_CAP, 6),
    dailyTokenFloor: num(env.LLM_DAILY_TOKEN_FLOOR, 2_000_000),
    dailyTokensPerTenant: num(env.LLM_DAILY_TOKENS_PER_TENANT, 40_000),
  },
  stripe: {
    secretKey: env.STRIPE_SECRET_KEY ?? "",
    webhookSecret: env.STRIPE_WEBHOOK_SECRET ?? "",
    priceCutover: env.STRIPE_PRICE_CUTOVER ?? "",
    pricePack: env.STRIPE_PRICE_PACK ?? "",
  },
  email: { resendKey: env.RESEND_API_KEY ?? "", from: env.EMAIL_FROM ?? "SenderSwitch <noreply@localhost>" },
  free: { tenants: 1, runs: 4 },
  cutoverMinTenants: 11,
};
