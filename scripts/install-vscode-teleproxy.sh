#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DAEMON_HOST="${TELEPROXY_HOST:-127.0.0.1}"
SSH_AUTOSTART="${TELEPROXY_SSH_AUTOSTART:-0}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --daemon-host)
      DAEMON_HOST="$2"
      shift 2
      ;;
    --ssh-tunnel)
      SSH_AUTOSTART=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

command -v npm >/dev/null 2>&1 || {
  echo "npm is required. Install Node.js 20+ first." >&2
  exit 1
}

cd "$ROOT"
if [[ -f package-lock.json ]]; then
  npm ci
else
  npm install
fi
npm run build

INSTALL_DIR="$HOME/.codex-teleproxy"
WRAPPER="$INSTALL_DIR/codex-teleproxy-vscode"
mkdir -p "$INSTALL_DIR"

cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export CODEX_REAL_CLI="\${CODEX_REAL_CLI:-\$(command -v codex || true)}"
export TELEPROXY_HOST="\${TELEPROXY_HOST:-$DAEMON_HOST}"
export TELEPROXY_SSH_AUTOSTART="\${TELEPROXY_SSH_AUTOSTART:-$SSH_AUTOSTART}"
exec node "$ROOT/dist/proxy.js" "\$@"
EOF

chmod +x "$WRAPPER"

echo "Installed VS Code wrapper:"
echo "  $WRAPPER"
echo
echo "Set VS Code setting chatgpt.cliExecutable to that path, then reload VS Code."
