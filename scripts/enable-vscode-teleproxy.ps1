$ErrorActionPreference = "Stop"

$file = Join-Path (Join-Path $env:USERPROFILE ".codex-teleproxy") "vscode-bypass.enabled"

if (Test-Path $file) {
  Remove-Item -LiteralPath $file -Force
}

Write-Host "Teleproxy bypass disabled for new VS Code Codex processes."
Write-Host "Reload VS Code or start a new Codex session for the change to take effect."
