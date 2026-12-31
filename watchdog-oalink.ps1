# OALink watchdog for Windows Task Scheduler.
# Probes /healthz; if OALink is not running or hangs, restart the OALink scheduled task.
# Only writes to logs\watchdog.log when it takes action (or fails to recover).
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$logFile = Join-Path $logDir 'watchdog.log'
$failFile = Join-Path $logDir 'watchdog.fails'
$url = 'http://127.0.0.1:8787/healthz'
$taskName = 'OALink'

function Write-WatchdogLog([string]$message) {
  try {
    if ((Test-Path -LiteralPath $logFile) -and ((Get-Item -LiteralPath $logFile).Length -gt 1MB)) {
      $old = "$logFile.old"
      if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $logFile -Destination $old -Force -ErrorAction SilentlyContinue
    }
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
  } catch {
    # Logging must never break the watchdog.
  }
}

function Test-OALinkHealthy {
  try {
    $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3
    return ($resp.StatusCode -eq 200 -and $resp.Content -match '"status"\s*:\s*"ok"')
  } catch {
    return $false
  }
}

function Reset-FailCount {
  Set-Content -LiteralPath $failFile -Value '0' -Encoding ASCII -ErrorAction SilentlyContinue
}

$fails = 0
if (Test-Path -LiteralPath $failFile) {
  [void][int]::TryParse(((Get-Content -LiteralPath $failFile -Raw -ErrorAction SilentlyContinue) + '').Trim(), [ref]$fails)
}

if (Test-OALinkHealthy) {
  if ($fails -gt 0) { Reset-FailCount }
  exit 0
}

# One quick retry in case the proxy is mid-startup.
Start-Sleep -Seconds 2
if (Test-OALinkHealthy) {
  if ($fails -gt 0) { Reset-FailCount }
  exit 0
}

$fails++
Set-Content -LiteralPath $failFile -Value ([string]$fails) -Encoding ASCII -ErrorAction SilentlyContinue

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) {
  Write-WatchdogLog "healthz failed and scheduled task '$taskName' was not found"
  exit 1
}

$state = [string]$task.State
if ($state -eq 'Running' -and $fails -lt 2) {
  # Give a just-started or busy process one more cycle before force-restarting it.
  Write-WatchdogLog "healthz failed (attempt $fails) but task is Running; will force restart if still failing next cycle"
  exit 0
}

if ($state -eq 'Running') {
  Write-WatchdogLog "healthz failed $fails times in a row; stopping task '$taskName' and restarting"
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  for ($i = 0; $i -lt 10; $i++) {
    Start-Sleep -Milliseconds 500
    $current = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $current -or [string]$current.State -ne 'Running') { break }
  }
}

# Stopping the scheduled task only kills the PowerShell wrapper; the node child
# process can survive as an orphan. Terminate only OALink's own node process
# (matched by its command line) so the fresh start can bind port 8787.
$orphans = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'oalink\.mjs' })
foreach ($p in $orphans) {
  try {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    Write-WatchdogLog "terminated unresponsive OALink node process pid=$($p.ProcessId)"
  } catch {}
}
if ($orphans.Count -gt 0) { Start-Sleep -Seconds 1 }

Start-ScheduledTask -TaskName $taskName
Reset-FailCount
Write-WatchdogLog "started task '$taskName' (previous state: $state, consecutive failures: $fails)"

for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 500
  if (Test-OALinkHealthy) {
    Write-WatchdogLog "healthz OK after restart"
    exit 0
  }
}

Write-WatchdogLog "restart attempted but healthz is still failing"
exit 1
