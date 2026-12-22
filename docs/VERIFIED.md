# What was verified, and how

Checked on 22 December 2026 by reading the pages listed. Nothing here was tested against a live tenant.

## Verified from Microsoft documentation

| Fact | Source |
|---|---|
| Rollout starts "toward the end of January 2027" and is gradual. Up to 50 mailboxes per tenant can be exempted until 31 March 2027, by a Global or Exchange Administrator, through the admin-center diagnostic at aka.ms/SMTPBasicAuthDiag ("Diag: SMTP Basic Auth Deprecation"), 10 addresses per submission. Setting `SmtpClientAuthenticationDisabled` to false does not exempt a mailbox. Blocked mail cannot be escalated to Support. | https://techcommunity.microsoft.com/blog/exchange/reminder-smtp-auth-basic-authentication-will-be-disabled-by-default-soon/4583078 |
| Earlier timeline, and that the final removal date is not yet set. | https://techcommunity.microsoft.com/blog/Exchange/updated-exchange-online-smtp-auth-basic-authentication-deprecation-timeline/4489835 |
| `550 5.7.30 Basic authentication is not supported for Client Submission` is the published reply. | https://techcommunity.microsoft.com/blog/exchange/exchange-online-to-retire-basic-auth-for-client-submission-smtp-auth/4114750 |
| SMTP AUTH clients report: Exchange admin center > Reports > Mail flow. Default 7 days, up to 90. Shows sender, domain, authentication protocol (Basic or Modern), TLS and messages sent, as a total for the period. No PowerShell or API equivalent. | https://learn.microsoft.com/en-us/exchange/monitoring/mail-flow-reports/mfr-smtp-auth-clients-report |
| `Get-MessageTraceV2`: 90 days of history, 10 days per query, 5,000 results. | https://learn.microsoft.com/en-us/powershell/module/exchangepowershell/get-messagetracev2 |
| OAuth for SMTP: smtp.office365.com, port 587, STARTTLS. SMTP AUTH must stay enabled on the mailbox. Needs an Entra app registration. | https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth |
| Connector relay: port 25 to the MX endpoint, identified by certificate or a static, unshared public IP. Not from shared cloud addresses. Can reach outside recipients. Direct send is internal only. | https://learn.microsoft.com/en-us/exchange/mail-flow-best-practices/how-to-set-up-a-multifunction-device-or-application-to-send-email-using-microsoft-365-or-office-365 |
| High Volume Email: generally available; smtp.hve.mx.microsoft, port 587; internal recipients only; 50 recipients and 10 MB per message; billed per recipient and unable to send without a billing policy; accepts passwords until September 2028; OAuth only when Security Defaults are on. | https://learn.microsoft.com/en-us/exchange/mail-flow-best-practices/high-volume-mails-m365 and https://techcommunity.microsoft.com/blog/exchange/high-volume-email-reaches-general-availability-in-exchange-online/4507353 |
| Graph sendMail scoped to one mailbox with RBAC for Applications. Application access policies are legacy. | https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac |
| Sign-in logs: the client app is "Authenticated SMTP". Reading them needs Entra ID P1 or P2 and AuditLog.Read.All. | https://learn.microsoft.com/en-us/graph/api/signin-list |

## Needs a real tenant

- **The collection script as a whole.** It has not been run.
- **The sign-in query.** The script asks the Graph beta endpoint for interactive and non-interactive sign-ins where the client app is "Authenticated SMTP" or "SMTP". Whether that filter is accepted as written, and which of the two names Graph returns, is unconfirmed.
- **Whether a refused SMTP sign-in appears in the sign-in log at all** once Microsoft enforces, and with what text. Failure detection and the "enforcement detected" alert depend on it.
- **Which SMTP reply the January 2027 phase returns**: 550 5.7.30, 535 5.7.139 or something else. The app recognises both.
- **Report CSV column names.** Undocumented. The parser looks for a sender column, a count column and an authentication column by loose matching.
- **Whether Global Reader is enough** for `Get-TransportConfig`, `Get-CASMailbox` and `Get-MessageTraceV2`. Inferred from role documentation, not tested.
- **Verification thresholds.** "Still using a password on 3 or more days after the fix" reopens an item; 14 quiet days or OAuth traffic clears it. Sensible, but not tuned on real data.

## Could not verify

- An exact enforcement start date. Microsoft has not published one. 25 January 2027 is an estimate.
- How many MSPs will pay for this rather than use a free report.

## Device catalog: how strong each source is

Every entry has `researched_at` and no `verified_at`. Vendor pages were opened for most. These rest on weaker ground and should be checked first:

| Entry | Why it is weak |
|---|---|
| Dell iDRAC ("no") | From a search excerpt of Dell's KB. The page itself would not open. |
| HP LaserJet Enterprise (FutureSmart 5.7) | Minimum version comes from dealer guides, not HP. |
| Lexmark (FW24) | Minimum version comes from dealer guides. |
| Brother | Trade-press report of one firmware line. No Brother list found. |
| Xerox WorkCentre ("no") | Xerox articles cover two models only. |
| QNAP ("yes") | QNAP's page does not use the word OAuth or mention work accounts. |
| Veeam (version 12) | The earliest version checked, not a stated minimum. |
| Canon imageCLASS, Sharp, Kyocera | Model-dependent, with no complete vendor list (Sharp's list uses Japan-market names). |
| Konica Minolta C364e family ("no") | Inferred from its absence in Konica Minolta's support notice, which says unlisted devices get no firmware. |

Marked unknown, so plans ask instead of guessing: Xerox VersaLink, HP OfficeJet Pro, Toshiba e-STUDIO, QuickBooks Desktop, Sage 50, Synology DSM, APC network cards, HPE iLO.
