$ErrorActionPreference = "Stop"

$dir = Join-Path $env:USERPROFILE ".codex-teleproxy"
$file = Join-Path $dir "vscode-bypass.enabled"

New-Item -ItemType Directory -Force -Path $dir | Out-Null
Set-Content -Path $file -Encoding ASCII -Value ("enabled " + (Get-Date).ToString("o"))

Write-Host "Teleproxy bypass enabled for new VS Code Codex processes."
Write-Host "Reload VS Code or start a new Codex session for the change to take effect."
