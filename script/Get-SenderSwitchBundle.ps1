<#
.SYNOPSIS
  Collects what SenderSwitch needs to find every device and app that still sends email through
  Exchange Online with a password (SMTP AUTH with Basic authentication). READ-ONLY.

.DESCRIPTION
  Writes one JSON file ("the bundle") to upload at SenderSwitch. It changes nothing in the tenant:
  every Exchange and Graph call is a Get- cmdlet or an HTTP GET. Read the script before you run it.

  What it reads:
    1. Tenant name, tenant ID and accepted domains          (Get-OrganizationConfig, Get-AcceptedDomain)
    2. The tenant-wide SMTP AUTH switch                     (Get-TransportConfig)
    3. Per-mailbox SMTP AUTH setting, for the senders only  (Get-CASMailbox, Get-EXOMailbox)
    4. Sign-ins by the "Authenticated SMTP" client          (Microsoft Graph, AuditLog.Read.All; needs Entra ID P1 or P2)
    5. Message trace for the senders only                   (Get-MessageTraceV2)
    6. The SMTP AUTH clients report CSV you exported by hand. Microsoft offers no cmdlet or API for
       that report, so export it first: Exchange admin center > Reports > Mail flow > SMTP AUTH clients,
       set the range to 90 days, choose Export, and pass the file with -SmtpAuthReportCsv.

  What leaves the tenant: mailbox addresses of the senders, their display names, sign-in times and
  source IP addresses, and for each traced message the time, subject, source IP and the recipient's
  DOMAIN (never the recipient's address). No message bodies and no attachments.

  If a step fails or is skipped, the bundle says so and SenderSwitch tells you what you lose.

.PARAMETER SmtpAuthReportCsv
  Path to the exported SMTP AUTH clients report. Strongly recommended: without it, senders are found
  from sign-in logs alone.

.PARAMETER ReportPeriodDays
  The range you chose when exporting the report: 7, 30 or 90. Default 90.

.PARAMETER Days
  How far back to read sign-ins and message trace. 1 to 90. Default 30.

.PARAMETER DelegatedOrganization
  A customer tenant's domain, to run against a customer through GDAP (passed to Connect-ExchangeOnline).

.PARAMETER TenantId
  The customer tenant ID for the Graph sign-in, when working through GDAP.

.EXAMPLE
  ./Get-SenderSwitchBundle.ps1 -SmtpAuthReportCsv ./smtp-auth-clients.csv

.EXAMPLE
  ./Get-SenderSwitchBundle.ps1 -SmtpAuthReportCsv ./report.csv -DelegatedOrganization contoso.com -TenantId 00000000-0000-0000-0000-000000000000

.NOTES
  Needs PowerShell 7 and ExchangeOnlineManagement 3.7.0 or later. Microsoft.Graph.Authentication is
  optional (sign-ins are skipped without it). Global Reader should be enough for every step.
  SenderSwitch 0.1. This script has not yet been run against a production tenant by its authors.
#>
[CmdletBinding()]
param(
  [string]$SmtpAuthReportCsv,
  [ValidateSet(7, 30, 90)][int]$ReportPeriodDays = 90,
  [ValidateRange(1, 90)][int]$Days = 30,
  [string]$OutFile = "./senderswitch-bundle.json",
  [string]$UserPrincipalName,
  [string]$DelegatedOrganization,
  [string]$TenantId,
  [ValidateRange(10, 2000)][int]$MaxTraceRowsPerSender = 200,
  [switch]$SkipSignIns,
  [switch]$SkipMessageTrace
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$now = (Get-Date).ToUniversalTime()
$start = $now.AddDays(-$Days)
$sources = [ordered]@{}
$bundle = [ordered]@{
  schema_version        = 1
  generated_at          = $now.ToString('o')
  script_version        = '0.1'
  tenant                = [ordered]@{ id = $null; name = 'Unnamed tenant'; accepted_domains = @() }
  sources               = $sources
  transport             = $null
  mailboxes             = @()
  smtp_auth             = @()
  smtp_auth_report_csv  = $null
  smtp_auth_report_days = $ReportPeriodDays
  sign_ins              = @()
  trace                 = @()
}
$senders = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

function Add-Step {
  # Runs one collection step and records whether it worked. A failure never stops the script.
  param([string]$Name, [scriptblock]$Action)
  try {
    & $Action
    if (-not $sources.Contains($Name)) { $sources[$Name] = @{ status = 'ok' } }
    Write-Host "  ok       $Name"
  }
  catch {
    $reason = "$($_.Exception.Message)"
    if ($reason.Length -gt 180) { $reason = $reason.Substring(0, 180) }
    $sources[$Name] = @{ status = 'failed'; reason = $reason }
    Write-Warning "  failed   ${Name}: $reason"
  }
}

Write-Host "SenderSwitch bundle collection (read-only). Looking back $Days days."

# ---- 6. the report CSV (local file; read first so we know which senders to look up) ----
if ($SmtpAuthReportCsv) {
  Add-Step 'smtp_auth_report' {
    if (-not (Test-Path -LiteralPath $SmtpAuthReportCsv)) { throw "File not found: $SmtpAuthReportCsv" }
    $bundle.smtp_auth_report_csv = Get-Content -LiteralPath $SmtpAuthReportCsv -Raw
    foreach ($row in (Import-Csv -LiteralPath $SmtpAuthReportCsv)) {
      foreach ($p in $row.PSObject.Properties) {
        if ($p.Value -match '^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$') { [void]$senders.Add($p.Value.Trim()); break }
      }
    }
  }
}
else {
  $sources['smtp_auth_report'] = @{ status = 'skipped'; reason = 'No -SmtpAuthReportCsv given' }
  Write-Warning "  skipped  smtp_auth_report: export it from the Exchange admin center and pass -SmtpAuthReportCsv for a complete list."
}

# ---- connect to Exchange Online ----
if (-not (Get-Module -ListAvailable -Name ExchangeOnlineManagement | Where-Object { $_.Version -ge [version]'3.7.0' })) {
  throw "ExchangeOnlineManagement 3.7.0 or later is needed. Install it with: Install-Module ExchangeOnlineManagement -Scope CurrentUser"
}
Import-Module ExchangeOnlineManagement
$exo = @{ ShowBanner = $false }
if ($UserPrincipalName) { $exo.UserPrincipalName = $UserPrincipalName }
if ($DelegatedOrganization) { $exo.DelegatedOrganization = $DelegatedOrganization }
Connect-ExchangeOnline @exo

# ---- 1. tenant ----
Add-Step 'tenant' {
  $org = Get-OrganizationConfig
  $bundle.tenant.name = if ($org.DisplayName) { "$($org.DisplayName)" } else { "$($org.Name)" }
  $conn = Get-ConnectionInformation | Select-Object -First 1
  if ($conn -and $conn.TenantID) { $bundle.tenant.id = "$($conn.TenantID)" }
  $bundle.tenant.accepted_domains = @(Get-AcceptedDomain | ForEach-Object { "$($_.DomainName)".ToLowerInvariant() })
}

# ---- 2. tenant-wide SMTP AUTH switch ----
Add-Step 'transport' {
  $bundle.transport = @{ smtp_client_auth_disabled = [bool](Get-TransportConfig).SmtpClientAuthenticationDisabled }
}

# ---- 4. sign-ins by the Authenticated SMTP client ----
if ($SkipSignIns) {
  $sources['sign_ins'] = @{ status = 'skipped'; reason = 'Skipped with -SkipSignIns' }
}
elseif (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {
  $sources['sign_ins'] = @{ status = 'skipped'; reason = 'Microsoft.Graph.Authentication module is not installed' }
  Write-Warning "  skipped  sign_ins: install Microsoft.Graph.Authentication to include source IP addresses and failed sign-ins."
}
else {
  Add-Step 'sign_ins' {
    Import-Module Microsoft.Graph.Authentication
    $mg = @{ Scopes = 'AuditLog.Read.All'; NoWelcome = $true }
    if ($TenantId) { $mg.TenantId = $TenantId }
    Connect-MgGraph @mg
    # The portal calls this client "Authenticated SMTP"; some Graph responses use "SMTP". Ask for both.
    # SMTP sign-ins are non-interactive, which the v1.0 endpoint does not return, so this uses beta.
    $since = $start.ToString('yyyy-MM-ddTHH:mm:ssZ')
    $filter = "createdDateTime ge $since and (clientAppUsed eq 'Authenticated SMTP' or clientAppUsed eq 'SMTP') and signInEventTypes/any(t: t eq 'interactiveUser' or t eq 'nonInteractiveUser')"
    $uri = "https://graph.microsoft.com/beta/auditLogs/signIns?`$top=500&`$select=createdDateTime,userPrincipalName,ipAddress,clientAppUsed,status&`$filter=$([uri]::EscapeDataString($filter))"
    $rows = [System.Collections.Generic.List[object]]::new()
    $pages = 0
    while ($uri -and $pages -lt 40) {
      $page = Invoke-MgGraphRequest -Method GET -Uri $uri -OutputType PSObject
      foreach ($s in $page.value) {
        if (-not $s.userPrincipalName) { continue }
        $code = if ($s.status) { [int]$s.status.errorCode } else { 0 }
        $rows.Add([ordered]@{
            sender  = "$($s.userPrincipalName)".ToLowerInvariant()
            time    = ([datetime]$s.createdDateTime).ToUniversalTime().ToString('o')
            ip      = if ($s.ipAddress) { "$($s.ipAddress)" } else { $null }
            basic   = $true
            success = ($code -eq 0)
            error   = if ($code -ne 0) { "$code $($s.status.failureReason)" } else { $null }
          })
        [void]$senders.Add("$($s.userPrincipalName)")
      }
      $uri = if ($page.PSObject.Properties['@odata.nextLink']) { $page.'@odata.nextLink' } else { $null }
      $pages++
    }
    if ($uri) { $sources['sign_ins'] = @{ status = 'ok'; reason = 'Stopped at 20,000 sign-ins; older ones were left out' } }
    $bundle.sign_ins = @($rows)
  }
}

Write-Host "  senders  $($senders.Count) found so far"

# ---- 3. per-mailbox settings, for the senders only ----
Add-Step 'mailboxes' {
  $list = [System.Collections.Generic.List[object]]::new()
  foreach ($addr in $senders) {
    $entry = [ordered]@{ address = $addr.ToLowerInvariant(); display_name = $null; type = $null; smtp_client_auth_disabled = $null }
    try {
      $mbx = Get-EXOMailbox -Identity $addr -ErrorAction Stop
      $entry.display_name = "$($mbx.DisplayName)"
      $entry.type = "$($mbx.RecipientTypeDetails)"
      $cas = Get-CASMailbox -Identity $addr -ErrorAction Stop
      if ($null -ne $cas.SmtpClientAuthenticationDisabled) { $entry.smtp_client_auth_disabled = [bool]$cas.SmtpClientAuthenticationDisabled }
    }
    catch { $entry.type = 'not a mailbox, or not readable' }
    $list.Add($entry)
  }
  $bundle.mailboxes = @($list)
}

# ---- 5. message trace, for the senders only ----
if ($SkipMessageTrace) {
  $sources['message_trace'] = @{ status = 'skipped'; reason = 'Skipped with -SkipMessageTrace' }
}
else {
  Add-Step 'message_trace' {
    $all = [System.Collections.Generic.List[object]]::new()
    $missed = 0
    foreach ($addr in $senders) {
      $got = [System.Collections.Generic.List[object]]::new()
      # Get-MessageTraceV2 accepts at most 10 days per query. Walk back in 10-day windows, newest first.
      $to = $now
      while ($to -gt $start -and $got.Count -lt $MaxTraceRowsPerSender) {
        $from = $to.AddDays(-10)
        if ($from -lt $start) { $from = $start }
        try {
          $res = Get-MessageTraceV2 -SenderAddress $addr -StartDate $from -EndDate $to -ResultSize ([Math]::Min(5000, $MaxTraceRowsPerSender)) -ErrorAction Stop
          foreach ($m in $res) {
            if ($got.Count -ge $MaxTraceRowsPerSender) { break }
            $rcpt = "$($m.RecipientAddress)"
            $domain = if ($rcpt.Contains('@')) { $rcpt.Split('@')[-1].ToLowerInvariant() } else { 'unknown' }
            $got.Add([ordered]@{
                sender    = $addr.ToLowerInvariant()
                time      = ([datetime]$m.Received).ToUniversalTime().ToString('o')
                recipient = "_@$domain"     # the recipient's address stays in the tenant; only its domain is sent
                subject   = "$($m.Subject)"
                status    = "$($m.Status)"
                from_ip   = if ($m.FromIP) { "$($m.FromIP)" } else { $null }
              })
          }
        }
        catch { $missed++ }
        $to = $from
        Start-Sleep -Milliseconds 300   # Get-MessageTraceV2 is throttled
      }
      $all.AddRange($got)
    }
    if ($missed) { $sources['message_trace'] = @{ status = 'ok'; reason = "$missed trace queries failed and were left out" } }
    $bundle.trace = @($all)
  }
}

# ---- write the bundle ----
$json = $bundle | ConvertTo-Json -Depth 6 -Compress
$outPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
[System.IO.File]::WriteAllText($outPath, $json, [System.Text.UTF8Encoding]::new($false))
Write-Host ""
Write-Host "Wrote ${outPath}: $($senders.Count) senders, $(@($bundle.sign_ins).Count) sign-ins, $(@($bundle.trace).Count) traced messages."
Write-Host "Nothing in the tenant was changed. Upload the file at SenderSwitch, then delete it."

Disconnect-ExchangeOnline -Confirm:$false | Out-Null
if (Get-Command Disconnect-MgGraph -ErrorAction SilentlyContinue) { try { Disconnect-MgGraph | Out-Null } catch { } }
