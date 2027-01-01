#!/usr/bin/env bash
# Relay deploy: one pass, safe to re-run.
#
#   sudo RELAY_ADMIN_USER=owner RELAY_ADMIN_PASSWORD='...' ./deploy.sh relay.example.com 3010 relay-marketing.example.com
#
# It installs the app under /opt/relay as its own system user, keeps the SQLite
# database in /var/lib/relay, writes /etc/relay/relay.env (mode 600), installs a
# systemd unit, adds an nginx server block for the domain, gets a certificate,
# and then checks every step. It never restarts or reconfigures another site:
# nginx is only reloaded after `nginx -t` passes.

set -Eeuo pipefail

DOMAIN="${1:-relay.example.com}"
PORT="${2:-3010}"
MARKETING_DOMAIN="${3:-${RELAY_MARKETING_DOMAIN:-}}"
REPO="${RELAY_REPO:-https://github.com/dcvibecodes/relay.git}"
BRANCH="${RELAY_BRANCH:-main}"

APP_DIR=/opt/relay
DATA_DIR=/var/lib/relay
ENV_DIR=/etc/relay
ENV_FILE="${ENV_DIR}/relay.env"
SERVICE=relay
RUN_USER=relay
NODE_MIN=20

log() { printf '\n==> %s\n' "$*"; }
die() { printf '\n!! %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run this with sudo (it creates a user, a service and an nginx site)."
[[ "$DOMAIN" =~ ^[a-zA-Z0-9.-]+$ ]] || die "domain looks wrong: $DOMAIN"
[[ "$PORT" =~ ^[0-9]+$ ]] || die "port must be a number: $PORT"

log "Checking the machine"
command -v nginx >/dev/null || die "nginx is not installed on this box."
command -v node >/dev/null || die "node is not installed. Install Node ${NODE_MIN}+ first; this script will not touch the box's Node install because other apps depend on it."
command -v npm >/dev/null || die "npm is not installed."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge "$NODE_MIN" ] || die "node $(node -v) is too old; Relay needs ${NODE_MIN}+."
command -v certbot >/dev/null || die "certbot is not installed (apt-get install certbot python3-certbot-nginx)."

log "Service user"
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "/home/${RUN_USER}" --shell /usr/sbin/nologin "$RUN_USER"
  echo "created user ${RUN_USER}"
else
  echo "user ${RUN_USER} already exists"
fi

log "Code in ${APP_DIR}"
# git refuses to work in a directory owned by another user unless it is marked safe.
git config --global --add safe.directory "$APP_DIR" 2>/dev/null || true
if [ -d "${APP_DIR}/.git" ]; then
  git -C "$APP_DIR" fetch --quiet origin "$BRANCH"
  git -C "$APP_DIR" checkout --quiet "$BRANCH"
  git -C "$APP_DIR" reset --hard --quiet "origin/${BRANCH}"
  echo "updated to $(git -C "$APP_DIR" rev-parse --short HEAD)"
else
  mkdir -p "$APP_DIR"
  git clone --quiet --branch "$BRANCH" "$REPO" "$APP_DIR"
  echo "cloned $(git -C "$APP_DIR" rev-parse --short HEAD)"
fi
chown -R "${RUN_USER}:${RUN_USER}" "$APP_DIR"

log "Dependencies (production only)"
sudo -u "$RUN_USER" npm --prefix "$APP_DIR" ci --omit=dev --no-audit --no-fund

log "Data directory"
mkdir -p "$DATA_DIR"
chown -R "${RUN_USER}:${RUN_USER}" "$DATA_DIR"
chmod 750 "$DATA_DIR"

log "Environment file ${ENV_FILE}"
mkdir -p "$ENV_DIR"
chmod 750 "$ENV_DIR"
if [ -f "$ENV_FILE" ]; then
  # Keep whatever is already there: a re-run must not reset a live install.
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

if [ -z "$MARKETING_DOMAIN" ] && [ -n "${RELAY_MARKETING_HOST:-}" ]; then
  MARKETING_DOMAIN="$RELAY_MARKETING_HOST"
fi
if [ -n "$MARKETING_DOMAIN" ]; then
  [[ "$MARKETING_DOMAIN" =~ ^[a-zA-Z0-9.-]+$ ]] || die "marketing domain looks wrong: $MARKETING_DOMAIN"
  [ "$MARKETING_DOMAIN" != "$DOMAIN" ] || die "marketing domain must differ from the app domain: $MARKETING_DOMAIN"
fi

ADMIN_USER="${RELAY_ADMIN_USER:-${ADMIN_USER:-owner}}"
ADMIN_PASSWORD="${RELAY_ADMIN_PASSWORD:-${ADMIN_PASSWORD:-}}"
ADMIN_NAME="${RELAY_ADMIN_NAME:-}"
GENERATED=no
if [ -z "$ADMIN_PASSWORD" ]; then
  ADMIN_PASSWORD="$(openssl rand -base64 24 | tr -d '\n/+=' | cut -c1-24)"
  GENERATED=yes
fi

esc() { printf '%s' "$1" | sed 's/[\\"$`]/\\&/g'; }
NAME_LINE=""
if [ -n "$ADMIN_NAME" ]; then
  NAME_LINE="RELAY_ADMIN_NAME=\"$(esc "$ADMIN_NAME")\""
fi
MARKETING_LINE=""
if [ -n "$MARKETING_DOMAIN" ]; then
  MARKETING_LINE="RELAY_MARKETING_HOST=\"$(esc "$MARKETING_DOMAIN")\""
fi
FEEDBACK_X_LINE=""
if [ -n "${RELAY_FEEDBACK_X_HANDLE:-}" ]; then
  FEEDBACK_X_LINE="RELAY_FEEDBACK_X_HANDLE=\"$(esc "$RELAY_FEEDBACK_X_HANDLE")\""
fi
HARNESS_LINES=""
if [ -n "${RELAY_HARNESS_SOCKET:-}" ]; then
  HARNESS_LINES="${HARNESS_LINES}RELAY_HARNESS_SOCKET=\"$(esc "$RELAY_HARNESS_SOCKET")\"\n"
fi
if [ -n "${RELAY_HARNESS_TOKEN:-}" ]; then
  HARNESS_LINES="${HARNESS_LINES}RELAY_HARNESS_TOKEN=\"$(esc "$RELAY_HARNESS_TOKEN")\"\n"
fi

umask 077
cat > "$ENV_FILE" <<ENVEOF
NODE_ENV=production
PORT=${PORT}
RELAY_DB=${DATA_DIR}/relay.db
RELAY_SECURE_COOKIES=1
RELAY_TRUST_PROXY=1
RELAY_ADMIN_USER="$(esc "$ADMIN_USER")"
RELAY_ADMIN_PASSWORD="$(esc "$ADMIN_PASSWORD")"
${NAME_LINE}
${MARKETING_LINE}
${FEEDBACK_X_LINE}
$(printf '%b' "$HARNESS_LINES")
ENVEOF
umask 022
chown "root:${RUN_USER}" "$ENV_FILE"
chmod 640 "$ENV_FILE"
echo "wrote ${ENV_FILE} (root:${RUN_USER}, 640)"

log "systemd unit"
cat > "/etc/systemd/system/${SERVICE}.service" <<UNITEOF
[Unit]
Description=Relay, a turn-based chat space for one person and several agents
After=network.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=/usr/bin/env node ${APP_DIR}/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=${DATA_DIR}
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNITEOF

systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"

log "Waiting for the app on 127.0.0.1:${PORT}"
READY=no
for _ in $(seq 1 40); do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/login" || true)"
  if [ "$CODE" = "200" ]; then READY=yes; break; fi
  sleep 0.5
done
if [ "$READY" != "yes" ]; then
  journalctl -u "$SERVICE" -n 30 --no-pager || true
  die "the app did not answer on 127.0.0.1:${PORT} (last code: ${CODE:-none}). Nothing else was changed."
fi
echo "app answers with 200 on 127.0.0.1:${PORT}"

SITE_DOMAINS=("$DOMAIN")
if [ -n "$MARKETING_DOMAIN" ]; then
  SITE_DOMAINS+=("$MARKETING_DOMAIN")
fi
CREATED_LINKS=""
CREATED_FILES=""
for site_domain in "${SITE_DOMAINS[@]}"; do
  log "nginx site for ${site_domain}"
  if [ -d /etc/nginx/sites-available ]; then
    SITE_AVAILABLE="/etc/nginx/sites-available/${site_domain}"
    SITE_ENABLED="/etc/nginx/sites-enabled/${site_domain}"
  else
    SITE_AVAILABLE="/etc/nginx/conf.d/${site_domain}.conf"
    SITE_ENABLED=""
  fi

  if [ -f "$SITE_AVAILABLE" ] && grep -q 'ssl_certificate' "$SITE_AVAILABLE"; then
    echo "keeping existing nginx site for ${site_domain}: it already has TLS configured"
    if ! grep -q 'client_max_body_size' "$SITE_AVAILABLE"; then
      tmp_site="${SITE_AVAILABLE}.relay.$$"
      awk 'BEGIN { done = 0 } { print; if (!done && $0 ~ /location[[:space:]]+\/[[:space:]]*\{/) { print "        client_max_body_size 8m;"; done = 1 } }' "$SITE_AVAILABLE" > "$tmp_site"
      mv "$tmp_site" "$SITE_AVAILABLE"
      echo "added client_max_body_size 8m to ${SITE_AVAILABLE}"
    fi
  else
    if [ ! -f "$SITE_AVAILABLE" ]; then CREATED_FILES="${CREATED_FILES} ${SITE_AVAILABLE}"; fi
    cat > "$SITE_AVAILABLE" <<NGINXEOF
server {
    listen 80;
    listen [::]:80;
    server_name ${site_domain};

    access_log /var/log/nginx/${site_domain}.access.log;
    error_log  /var/log/nginx/${site_domain}.error.log;

    location / {
        client_max_body_size 8m;
        proxy_pass http://127.0.0.1:${PORT};
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }
}
NGINXEOF
  fi

  if [ -n "$SITE_ENABLED" ]; then
    if [ ! -e "$SITE_ENABLED" ]; then CREATED_LINKS="${CREATED_LINKS} ${SITE_ENABLED}"; fi
    ln -sfn "$SITE_AVAILABLE" "$SITE_ENABLED"
  fi
done

log "Testing nginx before touching the running config"
if ! nginx -t; then
  for link in $CREATED_LINKS; do rm -f "$link"; done
  for file in $CREATED_FILES; do rm -f "$file"; done
  die "nginx rejected the new site, so nothing was reloaded. Check /etc/nginx for a conflicting server_name."
fi
systemctl reload nginx
echo "nginx reloaded"

for cert_domain in "${SITE_DOMAINS[@]}"; do
  log "Certificate for ${cert_domain}"
  if [ -d "/etc/letsencrypt/live/${cert_domain}" ]; then
    echo "certificate already present"
    certbot --nginx -d "$cert_domain" --non-interactive --keep-until-expiring --redirect >/dev/null || true
  else
    EMAIL_ARG=(--register-unsafely-without-email)
    if [ -n "${LETSENCRYPT_EMAIL:-}" ]; then EMAIL_ARG=(-m "$LETSENCRYPT_EMAIL"); fi
    certbot --nginx -d "$cert_domain" --non-interactive --agree-tos "${EMAIL_ARG[@]}" --redirect
  fi
done

log "Health checks"
FAIL=0
check() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" = "$expected" ]; then
    echo "  ok   ${label} (${actual})"
  else
    echo "  FAIL ${label} (got ${actual}, wanted ${expected})"
    FAIL=1
  fi
}

check "service is active" "active" "$(systemctl is-active "$SERVICE" || true)"
check "local /login" "200" "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/login" || echo 000)"
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://${DOMAIN}/login" || echo 000)"
# 301 is correct here: certbot redirects http to https.
if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "301" ] || [ "$HTTP_CODE" = "308" ]; then
  echo "  ok   public http /login (${HTTP_CODE}, https redirect)"
else
  echo "  FAIL public http /login (got ${HTTP_CODE})"
  FAIL=1
fi
check "public https /login" "200" "$(curl -s -o /dev/null -w '%{http_code}' "https://${DOMAIN}/login" || echo 000)"
check "setup page is closed" "302" "$(curl -s -o /dev/null -w '%{http_code}' "https://${DOMAIN}/setup" || echo 000)"
if [ -n "$MARKETING_DOMAIN" ]; then
  check "local marketing /" "200" "$(curl -s -o /dev/null -w '%{http_code}' -H "Host: ${MARKETING_DOMAIN}" "http://127.0.0.1:${PORT}/" || echo 000)"
  check "public https marketing /" "200" "$(curl -s -o /dev/null -w '%{http_code}' "https://${MARKETING_DOMAIN}/" || echo 000)"
  check "marketing /login is closed" "404" "$(curl -s -o /dev/null -w '%{http_code}' "https://${MARKETING_DOMAIN}/login" || echo 000)"
fi
check "nginx config" "ok" "$(nginx -t >/dev/null 2>&1 && echo ok || echo broken)"

if [ "$FAIL" -ne 0 ]; then
  echo
  echo "journalctl -u ${SERVICE} -n 50 --no-pager"
  die "one or more checks failed. The app is installed but not verified; nothing else on the box was touched."
fi

LIVE_LINES="Relay is live at https://${DOMAIN}"
if [ -n "$MARKETING_DOMAIN" ]; then
  LIVE_LINES="${LIVE_LINES}
  marketing page: https://${MARKETING_DOMAIN}"
fi

cat <<DONE

${LIVE_LINES}
  admin user: ${ADMIN_USER}
  admin password: $( [ "$GENERATED" = "yes" ] && echo "generated just now" || echo "as supplied" ), stored in ${ENV_FILE} and never printed
  database: ${DATA_DIR}/relay.db
  logs: journalctl -u ${SERVICE} -f

Re-running this script is safe: it pulls the latest main, reinstalls production
dependencies, rewrites the unit and the site, and re-runs the same checks. It
keeps the existing env file and the existing database.
DONE
