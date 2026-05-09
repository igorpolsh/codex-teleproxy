#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

for env_file in "$ROOT/.env" "$ROOT/.env.local"; do
  [[ -f "$env_file" ]] || continue
  set -a
  # shellcheck disable=SC1090
  . "$env_file"
  set +a
done

if [[ -z "${TELEGRAM_BOT_TOKEN:-}" ]]; then
  echo "TELEGRAM_BOT_TOKEN is required. Set it in the shell or create .env from .env.example." >&2
  exit 1
fi

if [[ -z "${TELEGRAM_ALLOWED_USER_IDS:-}" ]]; then
  echo "TELEGRAM_ALLOWED_USER_IDS is required. Set it in the shell or create .env from .env.example." >&2
  exit 1
fi

exec node "$ROOT/dist/daemon.js"
