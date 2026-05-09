@echo off
setlocal

for %%I in ("%~dp0..") do set "TELEPROXY_ROOT=%%~fI"

if not defined CODEX_REAL_CLI (
  for /f "usebackq delims=" %%F in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$extensions = Join-Path $env:USERPROFILE '.vscode\extensions'; Get-ChildItem -LiteralPath $extensions -Directory -Filter 'openai.chatgpt-*-win32-x64' | Sort-Object LastWriteTime -Descending | ForEach-Object { Join-Path $_.FullName 'bin\windows-x86_64\codex.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1"`) do set "CODEX_REAL_CLI=%%F"
)

if not defined CODEX_REAL_CLI (
  echo [codex-teleproxy] Could not find Codex CLI under "%USERPROFILE%\.vscode\extensions". 1>&2
  exit /b 1
)

if not defined TELEPROXY_HOST set "TELEPROXY_HOST=127.0.0.1"
if not defined TELEPROXY_SSH_AUTOSTART set "TELEPROXY_SSH_AUTOSTART=0"

node "%TELEPROXY_ROOT%\dist\proxy.js" %*
