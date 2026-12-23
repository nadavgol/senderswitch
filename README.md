# SenderSwitch

Finds every copier, scanner, app and script that still sends email through Microsoft 365 with a password, works out what each one is, picks the right fix, and keeps checking until none are left.

It is for MSPs. Microsoft starts refusing password-based SMTP sending (SMTP AUTH with Basic authentication) in Exchange Online toward the end of January 2027. Exemptions cover 50 mailboxes per tenant and end on 31 March 2027. When a sender breaks, the device shows no error: the scans just stop arriving.

**Version 0.1 is read-only and has no access to any tenant.** You bring the data in as a file. See [docs/progress.md](docs/progress.md) for what is built and what is not, and [docs/VERIFIED.md](docs/VERIFIED.md) for which Microsoft facts were checked against documentation and which still need a real tenant.

## Try it

Needs Node 24 or later.

```sh
npm install
npm run demo      # writes demo-bundle.json, a made-up tenant with ten senders
npm start         # http://localhost:3000
```

Sign in with any email address. With no email provider configured, the sign-in link is shown on the page. Go to Upload and choose `demo-bundle.json`.

```sh
npm test          # 58 tests: the 22 agent cases from the spec, plus the web app
npm run typecheck
```

## Using it on a real tenant

1. In the Exchange admin center go to Reports > Mail flow > SMTP AUTH clients. Set the range to 90 days and export the CSV. Microsoft offers no script or API for this report.
2. Either upload that CSV on its own (quickest, lower confidence), or run the collection script and upload the JSON it writes (best):

   ```powershell
   ./script/Get-SenderSwitchBundle.ps1 -SmtpAuthReportCsv ./smtp-auth-clients.csv
   ```

   The script only reads. It adds per-mailbox settings, sign-in source IP addresses and message-trace subjects, which is what lets SenderSwitch name the device. Read its header for exactly what it collects and what leaves the tenant.
3. Open the report. For each sender you get the likely device, a confidence level with the evidence behind it, the fix, and a step-by-step runbook.
4. Where it says **Needs 1 fact**, create a "Confirm this device" link and send it to the office manager or copier dealer. Their answer comes back for you to accept or reject.
5. When you have done the steps, mark the fix as applied. Upload fresh data a few days later (export the report with a 7-day range). SenderSwitch marks the sender clear, or reopens it with a different plan if it is still using a password.

## How it decides

```
upload -> minimise -> evidence -> hypotheses -> score -> gates -> plan -> runbook
                                      ^
                          Claude, only for senders the rules
                          cannot place at High confidence
```

- **Evidence** comes from subject lines, mailbox names, source IP addresses, recipient domains and timing. Each item has an ID.
- **Hypotheses** come from rules first. If the best is below High confidence and a model is configured, Claude proposes up to three, citing evidence IDs.
- **Only the scorer sets the confidence level.** A hypothesis that cites an ID that does not exist is discarded. A make or model the cited evidence does not support is stripped. The model can refine the rules' answer, never weaken it.
- **Only rules choose the fix.** A connector relay needs a static IP that a person has confirmed. High Volume Email needs every recipient to be internal. OAuth needs the device catalog to say the family supports it. If a gate is unknown, the plan is blocked on one named fact.
- **Nothing is written to a tenant.** The runbook contains commands for a person to run.

The device catalog is `packages/engine/catalog.json`: 31 device and app families with OAuth status, minimum firmware and source links. It was researched on 22 December 2026 from vendor documentation and has not been confirmed by a person, and every plan that relies on it says so. Microsoft's dates are in a database table, editable at `/app/admin/deadlines`.

## Data handling

- The uploaded file is parsed in memory and never stored.
- Before analysis, subjects are reduced to templates (device names kept, email addresses and numbers removed) and recipients to their domain. The collection script already strips recipient addresses before the file leaves the tenant.
- Stored: sender addresses, counts, source IP addresses, subject templates (only device names and a fixed list of common words are kept), recipient domains, and the analysis.
- Label photos sent through a confirm link are read by the model in memory and discarded. Only the make, model and firmware read from them are kept.
- Evidence summaries for uncertain senders are sent to the Claude API when a key is configured. Set `LLM_DISABLED=1` to stop that.
- The audit log is append-only: the database refuses updates and deletes. Deleting the account removes everything, the log included.

## Configuration

Copy `.env.example` to `.env`. Nothing is required locally. In production set `APP_SECRET`, `APP_URL`, an email provider key, and optionally the Claude and Stripe keys. For Claude credentials on your own machine: `ant auth login`, or set `ANTHROPIC_API_KEY`.

## Deploy

One container, SQLite on a mounted disk. `render.yaml` is a Render blueprint; the `Dockerfile` works anywhere. Point a Stripe webhook at `/webhooks/stripe` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `charge.refunded` and `customer.subscription.deleted`.

## Layout

```
packages/engine/   the agent: parsing, evidence, matching, fix selection, runbooks. Pure functions, no I/O.
apps/web/          Hono server, SQLite, server-rendered pages
script/            Get-SenderSwitchBundle.ps1 (read-only collection)
test/              engine cases and web tests
docs/              progress and verification notes
```

MIT licensed.
