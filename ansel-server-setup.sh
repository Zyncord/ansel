#!/bin/bash
# ansel-server-setup.sh
#
# One-shot setup for the ansel relay on a Debian/Ubuntu server with
# Apache + MariaDB (phpMyAdmin) + Node already installed. This script
# does NOT touch MariaDB, phpMyAdmin, FiveM, or anything else. It only:
#
#   - creates an unprivileged 'ansel' user
#   - installs certbot (if missing)
#   - enables Apache mods: proxy, proxy_http, proxy_wstunnel, ssl, rewrite, headers
#   - writes /etc/systemd/system/ansel-relay.service
#   - writes /etc/apache2/sites-available/ansel-chat.xyz.conf
#   - requests a Let's Encrypt cert
#   - writes the landing page
#
# Run as root. Tested on Debian 12 with Apache 2.4.67.
#
# Usage:
#   bash ansel-server-setup.sh
#
# It will ask for: domain, email, paths. Defaults are sensible.

set -e  # exit on any error
set -u  # treat unset vars as error
set -o pipefail

# Colors
RED=$'\e[0;31m'
GREEN=$'\e[0;32m'
YELLOW=$'\e[0;33m'
BLUE=$'\e[0;34m'
BOLD=$'\e[1m'
RESET=$'\e[0m'

# ---- Pre-flight checks ----

if [ "$(id -u)" -ne 0 ]; then
  echo "${RED}ERROR${RESET}: this script must be run as root. Try: ${BOLD}sudo bash $0${RESET}"
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "${RED}ERROR${RESET}: node is not installed. Install Node 20+ first."
  exit 1
fi

if ! command -v apache2 >/dev/null 2>&1; then
  echo "${RED}ERROR${RESET}: apache2 is not installed. This script is for Apache, not nginx."
  exit 1
fi

NODE_VER=$(node -v | tr -d 'v' | cut -d. -f1)
if [ "$NODE_VER" -lt 18 ]; then
  echo "${RED}ERROR${RESET}: node $NODE_VER is too old. Need 18+."
  exit 1
fi

echo "${GREEN}OK${RESET}: running as root, node $(node -v), apache2 $(apache2 -v 2>/dev/null | head -1 | awk '{print $3}')"
echo ""

# ---- Ask for inputs ----

read -p "Your domain (default: ansel-chat.xyz): " DOMAIN
DOMAIN=${DOMAIN:-ansel-chat.xyz}

read -p "Your email for Let's Encrypt (default: admin@${DOMAIN}): " EMAIL
EMAIL=${EMAIL:-admin@${DOMAIN}}

read -p "Code directory (default: /home/ansel): " CODE_DIR
CODE_DIR=${CODE_DIR:-/home/ansel}

read -p "Relay port (default: 3000): " RELAY_PORT
RELAY_PORT=${RELAY_PORT:-3000}

read -p "Relay version string (default: 0.3.0): " RELAY_VERSION
RELAY_VERSION=${RELAY_VERSION:-0.3.0}

echo ""
echo "${BOLD}Summary${RESET}:"
echo "  domain:        $DOMAIN"
echo "  email:         $EMAIL"
echo "  code dir:      $CODE_DIR"
echo "  relay port:    $RELAY_PORT (binds 127.0.0.1 only)"
echo "  version:       $RELAY_VERSION"
echo ""
read -p "Continue? [y/N] " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
  echo "Aborted."
  exit 0
fi

# ---- Step 1: unprivileged user ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 1/8${RESET}: create unprivileged user 'ansel'"
if id "ansel" >/dev/null 2>&1; then
  echo "  user 'ansel' already exists, skipping"
else
  useradd --system --shell /usr/sbin/nologin --home "$CODE_DIR" ansel
  echo "  ${GREEN}OK${RESET} user created"
fi
mkdir -p "$CODE_DIR/dist"
chown -R ansel:ansel "$CODE_DIR"
chmod 750 "$CODE_DIR"

# ---- Step 2: install certbot if missing ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 2/8${RESET}: certbot"
if command -v certbot >/dev/null 2>&1; then
  echo "  certbot already installed: $(certbot --version 2>&1 | head -1)"
else
  apt-get update -qq
  apt-get install -y certbot python3-certbot-apache
  echo "  ${GREEN}OK${RESET} certbot installed"
fi

# ---- Step 3: enable Apache modules ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 3/8${RESET}: enable Apache modules"
NEEDED_MODS="proxy proxy_http proxy_wstunnel ssl rewrite headers"
for mod in $NEEDED_MODS; do
  if apache2ctl -M 2>/dev/null | grep -q "${mod}_module"; then
    echo "  ${mod}_module: already enabled"
  else
    a2enmod "$mod" >/dev/null 2>&1
    echo "  ${GREEN}OK${RESET} enabled: ${mod}_module"
  fi
done

# ---- Step 4: write systemd service ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 4/8${RESET}: systemd service"
cat > /etc/systemd/system/ansel-relay.service << EOF
[Unit]
Description=ansel relay (zero-knowledge message router)
After=network.target

[Service]
Type=simple
User=ansel
Group=ansel
WorkingDirectory=$CODE_DIR
Environment=ANSEL_PORT=$RELAY_PORT
Environment=ANSEL_HOST=127.0.0.1
Environment=ANSEL_RELAY_ORIGIN=https://$DOMAIN
Environment=NODE_ENV=production
ExecStart=/usr/bin/node server/index.js
Restart=always
RestartSec=3
StandardOutput=null
StandardError=journal
NoNewPrivileges=true
PrivateTmp=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true

[Install]
WantedBy=multi-user.target
EOF
echo "  ${GREEN}OK${RESET} /etc/systemd/system/ansel-relay.service"

systemctl daemon-reload
systemctl enable ansel-relay >/dev/null 2>&1
systemctl restart ansel-relay
sleep 1
if systemctl is-active --quiet ansel-relay; then
  echo "  ${GREEN}OK${RESET} ansel-relay is active"
else
  echo "  ${YELLOW}WARN${RESET}: ansel-relay is not running. Did you upload the code to $CODE_DIR?"
  echo "         The code directory must contain: server/index.js, package.json, node_modules"
  echo "         Continue anyway — the relay will start once the code is in place."
fi

# ---- Step 5: write Apache vhost ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 5/8${RESET}: Apache vhost"
VHOST_FILE="/etc/apache2/sites-available/${DOMAIN}.conf"
cat > "$VHOST_FILE" << EOF
# HTTP -> HTTPS redirect
<VirtualHost *:80>
    ServerName $DOMAIN
    ServerAlias www.$DOMAIN

    # Let's Encrypt will fill these in. They're required for the apache
    # plugin to do its HTTP-01 challenge cleanly.
    Include /etc/letsencrypt/options-ssl-apache.conf
    SSLCertificateFile      /etc/letsencrypt/live/$DOMAIN/fullchain.pem
    SSLCertificateKeyFile   /etc/letsencrypt/live/$DOMAIN/privkey.pem

    RewriteEngine On
    RewriteRule ^(.*)$ https://%{HTTP_HOST}\$1 [R=301,L]
</VirtualHost>

# HTTPS main vhost
<VirtualHost *:443>
    ServerName $DOMAIN
    ServerAlias www.$DOMAIN

    SSLEngine on
    SSLCertificateFile      /etc/letsencrypt/live/$DOMAIN/fullchain.pem
    SSLCertificateKeyFile   /etc/letsencrypt/live/$DOMAIN/privkey.pem

    SSLProtocol all -SSLv2 -SSLv3 -TLSv1 -TLSv1.1
    SSLCipherSuite HIGH:!aNULL:!MD5
    SSLHonorCipherOrder on

    Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "DENY"
    Header always set Referrer-Policy "no-referrer"

    # Static download page
    DocumentRoot $CODE_DIR/dist
    <Directory $CODE_DIR/dist>
        Options -Indexes +FollowSymLinks
        AllowOverride None
        Require all granted
    </Directory>

    <FilesMatch "\.(exe|txt)$">
        Header set Content-Disposition "attachment"
    </FilesMatch>

    # API: relay on local port
    ProxyPass        /healthz  http://127.0.0.1:$RELAY_PORT/healthz
    ProxyPassReverse /healthz  http://127.0.0.1:$RELAY_PORT/healthz
    ProxyPass        /team     http://127.0.0.1:$RELAY_PORT/team
    ProxyPassReverse /team     http://127.0.0.1:$RELAY_PORT/team
    ProxyPass        /inbox    http://127.0.0.1:$RELAY_PORT/inbox
    ProxyPassReverse /inbox    http://127.0.0.1:$RELAY_PORT/inbox
    ProxyPass        /group    http://127.0.0.1:$RELAY_PORT/group
    ProxyPassReverse /group    http://127.0.0.1:$RELAY_PORT/group
    ProxyPass        /group/msg http://127.0.0.1:$RELAY_PORT/group/msg
    ProxyPassReverse /group/msg http://127.0.0.1:$RELAY_PORT/group/msg

    # WebSocket
    ProxyPass        /ws  ws://127.0.0.1:$RELAY_PORT/ws
    ProxyPassReverse /ws  ws://127.0.0.1:$RELAY_PORT/ws
</VirtualHost>
EOF
echo "  ${GREEN}OK${RESET} $VHOST_FILE"

# ---- Step 6: enable site ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 6/8${RESET}: enable site"
a2ensite "${DOMAIN}.conf" >/dev/null 2>&1 || true
echo "  ${GREEN}OK${RESET} enabled: ${DOMAIN}.conf"

# ---- Step 7: get TLS cert via Let's Encrypt ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 7/8${RESET}: Let's Encrypt"
echo "  Make sure the A-record for $DOMAIN points to this server first."
echo "  (If you didn't do that, Ctrl-C now and do it. Then re-run.)"
echo ""
read -p "Continue with cert request? [y/N] " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
  echo "  ${YELLOW}SKIPPED${RESET}: TLS not yet issued. Run later with:"
  echo "         certbot --apache -d $DOMAIN -d www.$DOMAIN"
else
  certbot --apache -d "$DOMAIN" -d "www.$DOMAIN" --non-interactive --agree-tos -m "$EMAIL" || {
    echo "  ${YELLOW}WARN${RESET}: certbot failed. Common causes:"
    echo "         - DNS A-record not pointing to this server yet"
    echo "         - Port 80 blocked by firewall"
    echo "         - Domain not registered"
    echo "         Run this manually once the issue is fixed:"
    echo "         certbot --apache -d $DOMAIN -d www.$DOMAIN"
  }
fi

# ---- Step 8: landing page ----
echo ""
echo "${BLUE}==>${RESET} ${BOLD}Step 8/8${RESET}: landing page"
cat > "$CODE_DIR/dist/index.html" << EOF
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>ansel — download</title>
<style>
  body { background:#0e0e10; color:#d8e1e8; font-family:ui-monospace,Consolas,monospace;
         max-width:680px; margin:60px auto; padding:0 20px; line-height:1.6; }
  h1 { color:#00e5ff; letter-spacing:0.12em; }
  a { color:#00e5ff; }
  a.btn { display:inline-block; border:1px solid #00e5ff; padding:10px 16px;
          text-decoration:none; margin:6px 6px 6px 0; border-radius:4px; }
  a.btn:hover { background:#00e5ff22; }
  code { background:#00000066; padding:2px 6px; border-radius:3px; }
  .small { opacity:0.7; font-size:13px; }
</style>
</head>
<body>
  <h1>a. ansel</h1>
  <p>End-to-end encrypted chat. Your identity is a 12-word seed.
     The relay on this server sees only ciphertext.</p>
  <p>
    <a class="btn" href="ansel-${RELAY_VERSION}-x64.exe">Download installer</a>
    <a class="btn" href="ansel-${RELAY_VERSION}-portable.exe">Download portable</a>
  </p>
  <p class="small">Windows will warn "Unknown publisher" — verify the
    SHA-256 checksum below before installing.</p>
  <p class="small">checksums: <a href="SHA256SUMS">SHA256SUMS</a></p>
</body>
</html>
EOF
chown ansel:ansel "$CODE_DIR/dist/index.html"
echo "  ${GREEN}OK${RESET} $CODE_DIR/dist/index.html"

# ---- Apache syntax check + reload ----
echo ""
echo "${BLUE}==>${RESET} Apache syntax check"
if apache2ctl -t 2>&1 | grep -q "Syntax OK"; then
  echo "  ${GREEN}OK${RESET} Syntax OK"
  systemctl reload apache2
  echo "  ${GREEN}OK${RESET} Apache reloaded"
else
  echo "  ${RED}ERROR${RESET}: Apache config has errors:"
  apache2ctl -t
  echo ""
  echo "  Likely cause: TLS cert not yet issued (Step 7 skipped or failed)."
  echo "  Fix the cert, then run: systemctl reload apache2"
  exit 1
fi

# ---- Final summary ----
echo ""
echo "${GREEN}${BOLD}=============================================${RESET}"
echo "${GREEN}${BOLD}  Setup complete${RESET}"
echo "${GREEN}${BOLD}=============================================${RESET}"
echo ""
echo "What you have now:"
echo "  - user 'ansel' (system, no shell)"
echo "  - systemd service: ansel-relay (auto-starts on boot, restarts on crash)"
echo "  - Apache vhost: $VHOST_FILE"
echo "  - Let's Encrypt cert (if Step 7 succeeded)"
echo "  - landing page at https://$DOMAIN/"
echo ""
echo "What you still need to do:"
echo "  1. Upload the ansel code to $CODE_DIR and run 'npm install --omit=dev'"
echo "     From your local PC:"
echo "       scp -r electron renderer server vendor package.json package-lock.json scripts root@$DOMAIN:$CODE_DIR/"
echo ""
echo "  2. Build the .exe on your local Windows PC, then scp to $CODE_DIR/dist/:"
echo "       \$env:ANSEL_RELAY_URL = 'wss://$DOMAIN/ws'"
echo "       npm run dist"
echo "       scp dist\\ansel-${RELAY_VERSION}-x64.exe      root@$DOMAIN:$CODE_DIR/dist/"
echo "       scp dist\\ansel-${RELAY_VERSION}-portable.exe root@$DOMAIN:$CODE_DIR/dist/"
echo ""
echo "  3. After the code is in place, start the relay:"
echo "       systemctl start ansel-relay"
echo "       systemctl status ansel-relay"
echo ""
echo "Useful commands:"
echo "  systemctl status ansel-relay      # is it running?"
echo "  journalctl -u ansel-relay -n 30   # last 30 journal lines"
echo "  systemctl restart ansel-relay     # restart"
echo "  curl https://$DOMAIN/healthz      # test it"
echo ""
