# OALink 一键启动脚本（Windows / PowerShell）
# 首次运行会从 .env.example 生成 .env；填好密钥后重新运行即可在后台启动并等待健康检查通过。
$ErrorActionPreference = 'Continue'
$root = $PSScriptRoot
Set-Location -LiteralPath $root

$envFile = Join-Path $root '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
    Copy-Item -LiteralPath (Join-Path $root '.env.example') -Destination $envFile
    Write-Host "已创建 .env（来自 .env.example）。"
    Write-Host "请先编辑 .env，填入 OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL，然后重新运行本脚本。"
    try { Start-Process notepad.exe -ArgumentList "`"$envFile`"" } catch {}
    exit 1
}

# 从 .env 读取端口（没有就用默认 8787）
$port = 8787
$portLine = Select-String -LiteralPath $envFile -Pattern '^\s*OALINK_PORT\s*=\s*(\d+)' | Select-Object -First 1
if ($portLine) { $port = [int]$portLine.Matches[0].Groups[1].Value }
$url = "http://127.0.0.1:$port/healthz"

function Test-OALinkHealthy {
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 2
        return ($resp.StatusCode -eq 200 -and $resp.Content -match '"status"\s*:\s*"ok"')
    } catch { return $false }
}

if (Test-OALinkHealthy) {
    Write-Host "OALink 已在运行: http://127.0.0.1:$port"
    exit 0
}

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not $node) {
    Write-Host "未找到 Node.js，请先安装 Node.js 20+：https://nodejs.org/"
    exit 1
}
$ver = (& $node --version) -replace '^v',''
if ([int]($ver.Split('.')[0]) -lt 20) {
    Write-Host "当前 Node.js 版本为 $ver，需要 20 或更高版本。"
    exit 1
}

# 提醒：密钥还是示例占位符时给出提示（仍允许启动，方便接本地 Ollama/vLLM）
$keyLine = Select-String -LiteralPath $envFile -Pattern '^\s*OPENAI_API_KEY\s*=\s*(.*)$' | Select-Object -First 1
if ($keyLine -and $keyLine.Matches[0].Groups[1].Value.Trim() -eq 'sk-your-upstream-key') {
    Write-Host "提示：.env 中的 OPENAI_API_KEY 仍是示例占位符，请确认已填入真实密钥。"
}

$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$stdout = Join-Path $logDir 'oalink.out.log'
$stderr = Join-Path $logDir 'oalink.err.log'

Start-Process -FilePath $node -ArgumentList @('--env-file=.env', 'oalink.mjs') -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr | Out-Null

for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    if (Test-OALinkHealthy) {
        Write-Host "OALink 已启动: http://127.0.0.1:$port"
        if (Test-Path -LiteralPath $stdout) { Get-Content -LiteralPath $stdout -Tail 2 | ForEach-Object { Write-Host $_ } }
        Write-Host "日志: $stdout / $stderr"
        exit 0
    }
}

Write-Host "OALink 启动失败，错误日志如下:"
if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Tail 20 }
exit 1
