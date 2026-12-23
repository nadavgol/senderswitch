# Progress

Status on 22 December 2026. Version 0.1.

## Built and tested

64 automated tests pass (`npm test`), and the upload-to-report flow was run by hand against a local server with the demo bundle.

| Area | What works |
|---|---|
| Bringing data in | Upload of the script's JSON bundle or the raw SMTP AUTH clients report CSV. Upload by API key (`POST /api/uploads`). Re-checks merge with what is already stored. |
| The agent | Evidence from subjects, mailbox names, IP addresses, recipients and timing. Rule-based matching for 31 device and app families. Claude for senders below High confidence, with one retry. Deterministic confidence scoring. Rule-based fix selection with hard gates. "Needs 1 fact". Two devices on one mailbox. Decommission candidates. |
| Output | Per-tenant report, per-sender page with evidence, runbook as Markdown and PDF, plain-language client email, ranked exemption list capped at 50 with a paste block in batches of 10. |
| People in the loop | "Confirm this device" link with a public form and optional label photo. Nothing from the form counts until a technician accepts it. Technicians can also enter facts directly. |
| Follow-up | Mark a fix applied; the next upload marks it clear or reopens it with the failed guess excluded. Alerts for new senders, failure bursts, reopened items, detected enforcement and expiring exemptions, by email, at most once a day each. |
| Shared mailboxes | Asks how many devices send from an address like `scanner@`. Holds confidence at Medium when subjects or IP addresses hint at more than one. Devices are listed and marked as moved one by one, and the step that turns password sending off is held back until all have moved, or dropped if one of them uses OAuth. The data cannot count identical machines, so a person has to. |
| Account | Sign-in by emailed link. Free plan limits. Stripe Checkout for both paid plans, the customer portal and webhooks. Share links with addresses, names, domains and IP addresses removed. Append-only audit log with CSV export. Account deletion. |
| Safety | Account isolation on every lookup. CSRF token plus Origin check. Strict Content-Security-Policy with no scripts. Per-run and per-day model spend caps and a kill switch. Subjects and recipients minimised before storage. |
| Public pages | Landing page, pricing, two error-code pages, an exemption how-to, a "scan to email stopped" page and one page per copier maker generated from the catalog. |

Of the 22 test cases in the build prompt, 21 are covered. Two of those are covered in a different form, and one does not apply:

- Case 17 (GDAP role missing) does not apply, because there are no connected tenants. Its second half, never presenting partial data as complete, is covered: a report built from the CSV alone lists what was missing.
- Case 19 (write attempt blocked) assumed a worker that runs cmdlets. There is none, so the test instead checks that the collection script contains only read cmdlets and GET requests, and that the web app calls no Microsoft endpoint at all.
- Case 20 (cross-account isolation) is tested for every tenant and sender route, and the refused request is written to the requester's audit log.

## Deviations from the build prompt

1. **Stack.** TypeScript on Node 24 with Hono and SQLite in one container, not Python with FastAPI, Next.js, Postgres and a PowerShell worker. It matches the other projects in this folder, and with no connected tenants in this version there is nothing for a worker or a second service to do.
2. **No connected tenants.** GDAP and per-tenant admin consent (paths A and B) are not built. They need a multi-tenant Entra app registration, publisher verification and test tenants. Only path C (upload) exists. Because of this, re-checks happen when someone uploads fresh data, not on a daily schedule.
3. **No PSA or RMM integration.** No ConnectWise, Autotask or HaloPSA ticket sync.
4. **Alerts by email only.** No Teams or Slack webhooks.
5. **Label photos are not kept.** The prompt stores them for 90 days. Here the model reads the photo in memory and only the make, model and firmware are kept.
6. **One model for both tasks.** Matching and photo reading both use Claude Sonnet 5.5. The model names are configuration.
7. **One user per account.** Roles exist in the schema (owner, tech, viewer) but there is no invite flow.

## Where the build prompt was wrong

Checked against Microsoft's documentation on 22 December 2026. Sources are in [VERIFIED.md](VERIFIED.md).

- The SMTP AUTH clients report **cannot be pulled by script or API**. It is portal-only, so the collection script takes the exported CSV as an input.
- That report is a **total per sender for the chosen period**, not a daily series. Follow-up checks therefore need a fresh 7-day export, or sign-in logs.
- High Volume Email uses **smtp.hve.mx.microsoft** (the older smtp-hve.office365.com is being retired), is **billed per recipient**, and an account with no billing policy cannot send.
- Graph sendMail should be scoped with **RBAC for Applications**. Application access policies are legacy, and granting Mail.Send in Entra as well cancels the scoping.
- The exemption diagnostic takes **10 addresses per submission**, 50 in total.
- `535 5.7.139` is not officially tied to this change. `550 5.7.30` is the reply Microsoft has published. Which one tenants will see in January is not known.
- Microsoft has given no exact enforcement date, only "toward the end of January 2027". The app uses 25 January 2027 as an editable estimate and says "around".
- Azure Communication Services Email is being retired, so it is not offered as a relay.

## Before launch

1. **Run the collection script against a real tenant.** It has never been executed: there is no PowerShell or test tenant on the build machine. The sign-in query in particular is unproven (see VERIFIED.md).
2. **Test with real report exports.** The CSV column names are undocumented. The parser matches headers loosely, but it has only seen made-up files.
3. **Have a person confirm the catalog**, starting with the weak entries listed in VERIFIED.md. Set `verified_at` on each entry as it is checked; the "not confirmed by a person" warning then disappears from plans that use it.
4. **Run one real model call.** The Claude integration is type-checked against the SDK and tested with a stand-in, but no request has been sent.
5. **Set up Stripe** (two prices, the webhook) and an email provider, then make one test payment. Stripe was tested with signed fake events only.
6. Add a privacy policy and terms before taking real tenant data.
7. Decide whether to build connected tenants. Without them, the "keeps checking until none are left" promise depends on the MSP uploading again.
