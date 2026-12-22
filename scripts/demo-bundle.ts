/** Writes a made-up bundle to try the app with: `npm run demo`, then upload demo-bundle.json. */
import { writeFileSync } from "node:fs";
import { CASES, makeBundle } from "../test/fixtures.ts";

const now = new Date().toISOString();
const bundle = makeBundle(
  [
    CASES.canon,
    CASES.frontdesk,
    CASES.konica,
    CASES.konicaInternal,
    CASES.script,
    CASES.twoDevices,
    CASES.quiet,
    CASES.modern,
    { address: "backup@contoso.com", basic: { days: 40, perDay: 1 }, trace: [{ subject: "[Success] Veeam Backup & Replication: Daily job (3 machines)", ip: "203.0.113.14" }] },
    { address: "ricoh-level2@contoso.com", displayName: "Ricoh IM C3000 Level 2", basic: { days: 40, perDay: 9 }, signInIp: "203.0.113.14", trace: [{ subject: "Scanned document from RICOH IM C3000", ip: "203.0.113.14" }] },
  ],
  { generated_at: now, tenant: { id: "11111111-2222-3333-4444-555555555555", name: "Contoso Dental (demo)", accepted_domains: ["contoso.com"] } },
);
writeFileSync("demo-bundle.json", JSON.stringify(bundle));
console.log(`Wrote demo-bundle.json (${bundle.smtp_auth.length} report rows, ${bundle.trace.length} traced messages). Upload it at /app/upload.`);
