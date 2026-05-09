param(
  [string]$DaemonHost = $env:TELEPROXY_HOST,
  [switch]$UseSshTunnel
)

$ErrorActionPreference = "Stop"

if (-not $DaemonHost) { $DaemonHost = "127.0.0.1" }

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$installDir = Join-Path $env:USERPROFILE ".codex-teleproxy"
$launcherDir = Join-Path $installDir "launcher"
$launcherExe = Join-Path $launcherDir "codex-teleproxy-launcher.exe"
$launcherEnv = Join-Path $installDir "launcher.env"
$wrapper = Join-Path $installDir "codex-teleproxy.cmd"
$sshAutostart = if ($UseSshTunnel) { "1" } else { "0" }

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw "npm is required. Install Node.js 20+ first."
}
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
  throw ".NET SDK is required to build the Windows VS Code launcher."
}

Push-Location $root
try {
  if (Test-Path -LiteralPath "package-lock.json") { npm ci } else { npm install }
  npm run build
  dotnet publish "launcher\CodexTeleproxyLauncher.csproj" -c Release -o $launcherDir --nologo
} finally {
  Pop-Location
}

New-Item -ItemType Directory -Force -Path $installDir | Out-Null

@"
TELEPROXY_ROOT=$root
TELEPROXY_HOST=$DaemonHost
TELEPROXY_SSH_AUTOSTART=$sshAutostart
"@ | Set-Content -LiteralPath $launcherEnv -Encoding ASCII

@'
@echo off
"%~dp0launcher\codex-teleproxy-launcher.exe" %*
'@ | Set-Content -LiteralPath $wrapper -Encoding ASCII

Write-Host "Installed VS Code launcher:"
Write-Host "  $launcherExe"
Write-Host "Installed shell wrapper:"
Write-Host "  $wrapper"
Write-Host "Installed launcher config:"
Write-Host "  $launcherEnv"
Write-Host ""
Write-Host "Set VS Code setting chatgpt.cliExecutable to the launcher .exe path, then reload VS Code."
