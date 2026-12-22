import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { openDb } from "./db.ts";
import { billingEnabled } from "./services/billing.ts";
import { llmAvailable } from "./services/llm.ts";

openDb(config.databasePath);
const app = createApp();
const server = serve({ fetch: app.fetch, port: config.port, hostname: process.env.HOST ?? "0.0.0.0" }, () => {
  console.log(`[senderswitch] listening on ${config.appUrl}`);
  console.log(`[senderswitch] model matching: ${llmAvailable() ? "on" : "off (rules only)"} · card payments: ${billingEnabled() ? "on" : "off"} · email: ${config.email.resendKey ? "Resend" : config.production ? "OFF: nobody can sign in until RESEND_API_KEY is set" : "off (sign-in links are shown on the page)"}`);
});
server.on("error", (e) => {
  console.error(`[senderswitch] server error: ${(e as Error).message}`);
  process.exit(1);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
