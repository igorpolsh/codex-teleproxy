param(
  [string]$DaemonHost = $env:TELEPROXY_HOST,
  [switch]$UseSshTunnel
)

$ErrorActionPreference = "Stop"

if (-not $DaemonHost) { $DaemonHost = "127.0.0.1" }

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$installDir = Join-Path $env:USERPROFILE ".codex-teleproxy"
$wrapper = Join-Path $installDir "codex-teleproxy-vscode.cmd"
$proxyJs = Join-Path $root "dist\proxy.js"
$sshAutostart = if ($UseSshTunnel) { "1" } else { "0" }

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw "npm is required. Install Node.js 20+ first."
}

Push-Location $root
try {
  if (Test-Path -LiteralPath "package-lock.json") { npm ci } else { npm install }
  npm run build
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null

@"
@echo off
setlocal

if not defined CODEX_REAL_CLI (
  for /f "usebackq delims=" %%F in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "`$extensions = Join-Path `$env:USERPROFILE '.vscode\extensions'; Get-ChildItem -LiteralPath `$extensions -Directory -Filter 'openai.chatgpt-*-win32-x64' | Sort-Object LastWriteTime -Descending | ForEach-Object { Join-Path `$_.FullName 'bin\windows-x86_64\codex.exe' } | Where-Object { Test-Path -LiteralPath `$_ } | Select-Object -First 1"`) do set "CODEX_REAL_CLI=%%F"
)

if not defined CODEX_REAL_CLI set "CODEX_REAL_CLI=codex"
if not defined TELEPROXY_HOST set "TELEPROXY_HOST=$DaemonHost"
if not defined TELEPROXY_SSH_AUTOSTART set "TELEPROXY_SSH_AUTOSTART=$sshAutostart"

node "$proxyJs" %*
"@ | Set-Content -LiteralPath $wrapper -Encoding ASCII

Write-Host "Installed VS Code wrapper:"
Write-Host "  $wrapper"
Write-Host ""
Write-Host "Set VS Code setting chatgpt.cliExecutable to that path, then reload VS Code."
