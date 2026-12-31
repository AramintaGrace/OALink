# OALink hidden launcher for Windows Task Scheduler.
# Writes stdout/stderr to logs\oalink.out.log / logs\oalink.err.log (overwritten on each start).
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
Set-Location -LiteralPath $root
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# Avoid launching a second copy if the proxy is already healthy.
try {
  $probe = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:8787/healthz' -TimeoutSec 1
  if ($probe.StatusCode -eq 200) { exit 0 }
} catch {
  # Not running yet.
}

$node = 'C:\Program Files\Node.js\node-v24.16.0\node.exe'
if (-not (Test-Path -LiteralPath $node)) {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $command) { exit 1 }
  $node = $command.Source
}

$stdout = Join-Path $logDir 'oalink.out.log'
$stderr = Join-Path $logDir 'oalink.err.log'
$process = Start-Process -FilePath $node -ArgumentList @('--env-file=.env', 'oalink.mjs') -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru -Wait
exit $process.ExitCode
