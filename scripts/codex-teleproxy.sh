#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export CODEX_REAL_CLI="${CODEX_REAL_CLI:-$(command -v codex || true)}"
export TELEPROXY_HOST="${TELEPROXY_HOST:-127.0.0.1}"
export TELEPROXY_SSH_AUTOSTART="${TELEPROXY_SSH_AUTOSTART:-0}"
exec node "$ROOT/dist/proxy.js" "$@"
