$ErrorActionPreference = "Stop"

$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

foreach ($envFileName in @(".env", ".env.local")) {
  $envFile = Join-Path $root $envFileName
  if (-not (Test-Path -LiteralPath $envFile)) { continue }

  Get-Content -LiteralPath $envFile | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $parts = $line.Split("=", 2)
    if ($parts.Count -ne 2) { return }
    [Environment]::SetEnvironmentVariable($parts[0].Trim(), $parts[1].Trim(), "Process")
  }
}

if (-not $env:TELEGRAM_BOT_TOKEN) {
  throw "TELEGRAM_BOT_TOKEN is required. Set it in the shell or create .env from .env.example."
}

if (-not $env:TELEGRAM_ALLOWED_USER_IDS) {
  throw "TELEGRAM_ALLOWED_USER_IDS is required. Set it in the shell or create .env from .env.example."
}

node (Join-Path $root "dist\daemon.js")
