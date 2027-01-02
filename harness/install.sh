#!/usr/bin/env bash
# Optional Relay Agent Harness installer. Run as root AFTER Relay is installed.
# Installs or updates only the separate harness service; Relay itself is unchanged.
set -Eeuo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="/opt/relay-harness"
DATA_DIR="/var/lib/relay-harness"
ENV_DIR="/etc/relay-harness"
ENV_FILE="$ENV_DIR/harness.env"
RELAY_ENV="/etc/relay/relay.env"
UNIT="/etc/systemd/system/relay-harness.service"
SERVICE="relay-harness"
SERVICE_USER="relay-harness"
RELAY_USER="relay"
SOCKET="$DATA_DIR/run/control.sock"
RESTART_RELAY="${RESTART_RELAY:-0}"

if [ "$(id -u)" -ne 0 ]; then
  echo "relay-harness install: run as root" >&2
  exit 1
fi
command -v python3 >/dev/null || { echo "relay-harness install: python3 is required" >&2; exit 1; }
if ! id "$RELAY_USER" >/dev/null 2>&1; then
  echo "relay-harness install: Relay user '$RELAY_USER' not found. Install Relay first." >&2
  exit 1
fi

if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin --no-create-home "$SERVICE_USER"
fi

install -d -m 0755 -o root -g root "$APP_DIR" "$APP_DIR/templates"
rm -rf "$APP_DIR/templates"
cp -R "$SOURCE_DIR/templates" "$APP_DIR/templates"
install -m 0644 -o root -g root "$SOURCE_DIR/relay_harness.py" "$APP_DIR/relay_harness.py"
GUIDE_SRC="$SOURCE_DIR/../relay-guide.json"
if [ ! -f "$GUIDE_SRC" ]; then
  echo "relay-harness install: relay-guide.json is missing beside harness/" >&2
  exit 1
fi
install -m 0644 -o root -g root "$GUIDE_SRC" "$APP_DIR/relay-guide.json"
chown -R root:root "$APP_DIR"
chmod -R go-w "$APP_DIR"

install -d -m 0750 -o "$SERVICE_USER" -g "$RELAY_USER" "$DATA_DIR"
install -d -m 2770 -o "$SERVICE_USER" -g "$RELAY_USER" "$DATA_DIR/run"
install -d -m 0750 -o root -g "$SERVICE_USER" "$ENV_DIR"

TOKEN=""
if [ -f "$ENV_FILE" ]; then
  TOKEN="$(sed -n 's/^HARNESS_TOKEN=//p' "$ENV_FILE" | head -1 || true)"
fi
if [ -z "$TOKEN" ] && [ -f "$RELAY_ENV" ]; then
  TOKEN="$(sed -n 's/^RELAY_HARNESS_TOKEN=//p' "$RELAY_ENV" | head -1 || true)"
fi
if [ -z "$TOKEN" ]; then
  TOKEN="$(python3 - <<'PY'
import secrets
print(secrets.token_hex(32))
PY
)"
fi

umask 027
cat > "$ENV_FILE" <<EOF
HARNESS_DB=$DATA_DIR/state.db
HARNESS_WORKSPACES=$DATA_DIR/agents
HARNESS_SOCKET=$SOCKET
HARNESS_TOKEN=$TOKEN
HARNESS_WAIT_SECONDS=25
EOF
chown root:"$SERVICE_USER" "$ENV_FILE"
chmod 0640 "$ENV_FILE"

if [ -f "$RELAY_ENV" ] || [ -d "$(dirname "$RELAY_ENV")" ]; then
  install -d -m 0755 -o root -g root "$(dirname "$RELAY_ENV")"
  touch "$RELAY_ENV"
  python3 - "$RELAY_ENV" "$SOCKET" "$TOKEN" <<'PY'
import os, sys
path, socket_path, token = sys.argv[1:4]
wanted = {"RELAY_HARNESS_SOCKET": socket_path, "RELAY_HARNESS_TOKEN": token}
lines = []
if os.path.exists(path):
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            key = line.split("=", 1)[0].strip() if "=" in line else ""
            if key in wanted:
                continue
            lines.append(line.rstrip("\n"))
for key, value in wanted.items():
    lines.append(f"{key}={value}")
tmp = path + ".tmp-harness"
with open(tmp, "w", encoding="utf-8") as handle:
    handle.write("\n".join(lines) + "\n")
os.chmod(tmp, 0o640)
try:
    import grp
    gid = grp.getgrnam("relay").gr_gid
    os.chown(tmp, 0, gid)
except Exception:
    pass
os.replace(tmp, path)
PY
  RELAY_ENV_CHANGED=1
else
  RELAY_ENV_CHANGED=0
fi

cat > "$UNIT" <<EOF
[Unit]
Description=Relay Agent Harness (optional separate model agent service)
After=network.target relay.service
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_USER
SupplementaryGroups=$RELAY_USER
WorkingDirectory=$DATA_DIR
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/env python3 $APP_DIR/relay_harness.py
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictRealtime=true
ReadWritePaths=$DATA_DIR
MemoryHigh=96M
MemoryMax=160M
TasksMax=128
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"
chmod 0750 "$DATA_DIR"
chmod 2770 "$DATA_DIR/run"
chmod 0660 "$SOCKET" 2>/dev/null || true
sleep 0.5
if ! systemctl is-active --quiet "$SERVICE"; then
  echo "relay-harness install: service did not start" >&2
  systemctl status "$SERVICE" --no-pager >&2 || true
  exit 1
fi
if [ ! -S "$SOCKET" ]; then
  echo "relay-harness install: socket missing: $SOCKET" >&2
  exit 1
fi

if [ "$RESTART_RELAY" = "1" ] || [ "$RELAY_ENV_CHANGED" = "1" ]; then
  systemctl restart relay || true
fi
echo "relay-harness installed and running."
echo "Relay env updated with RELAY_HARNESS_SOCKET and RELAY_HARNESS_TOKEN."
echo "Restart Relay if it was already running without these variables."
