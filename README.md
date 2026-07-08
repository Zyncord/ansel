# ansel — setup on your magic-hosting vServer

This guide is written for **your exact server**: Debian 12, Apache 2.4.67,
Node 22, FiveM on 30120/40120, MariaDB for phpMyAdmin. The relay is added
**next to** the existing stack — FiveM, phpMyAdmin, and the rest keep
working unchanged.

> Total time: about 20 minutes.

---

## What you get at the end

- A download page at `https://ansel-chat.xyz/`
- A relay at `wss://ansel-chat.xyz/ws` (routes messages between users)
- TLS via Let's Encrypt (free, auto-renewing)
- Relay runs as a systemd service: survives `PuTTY` close, survives reboots,
  restarts automatically on crash
- FiveM keeps running on 30120 (game) and 40120 (txAdmin)
- phpMyAdmin keeps running on the server IP at `/phpmyadmin`

---

## Step 1 — point your domain at the server

In your domain registrar's DNS (Cloudflare, Namecheap, Hetzner DNS — wherever
you bought `ansel-chat.xyz`), add an **A record**:

| Type | Name | Value | TTL |
|---|---|---|---|
| A | `@` | `<your-server-ip>` | 300 |
| A | `www` | `<your-server-ip>` | 300 |

Get the server IP from your magic-hosting panel, or from the running
session: `hostname -I` on the server.

Test from any machine:

```bash
ping ansel-chat.xyz
# should resolve to your server IP
```

DNS changes can take 1-5 minutes. Wait until `ping` works before continuing.

## Step 2 — open PuTTY, log in, become root

```
ssh root@ansel-chat.xyz
```

If you have a non-root user with sudo, use that and prepend `sudo` to the
commands below. The rest of this guide assumes root.

```bash
apt update && apt upgrade -y
```

## Step 3 — install the missing pieces

Node.js 22 is already installed. Apache is already installed. We need:

- `certbot` (Let's Encrypt client)
- Apache modules: `proxy`, `proxy_http`, `proxy_wstunnel`, `ssl`, `rewrite`,
  `headers`

```bash
apt install -y certbot python3-certbot-apache
a2enmod proxy proxy_http proxy_wstunnel ssl rewrite headers
systemctl restart apache2
```

`a2enmod` creates symlinks in `/etc/apache2/mods-enabled/`. Verify:

```bash
apache2ctl -M | grep -E "proxy|wstunnel|ssl"
# you should see: proxy_module, proxy_http_module, proxy_wstunnel_module,
#                 ssl_module, rewrite_module, headers_module
```

## Step 4 — firewall

```bash
apt install -y ufw
ufw allow OpenSSH
ufw allow 'WWW Full'    # 80 + 443
ufw enable
ufw status
```

`OpenSSH` must be allowed or you lock yourself out. `WWW Full` opens 80
and 443 for the relay and the download page.

FiveM uses ports 30120 and 40120. If you currently have those open in
firewall (or through magic-hosting's panel), leave them. If not, decide
whether to expose them based on how players connect — out of scope for
this guide.

## Step 5 — create the unprivileged user and the code directory

We do **not** run the relay as root. A dedicated user limits damage if
the relay gets compromised.

```bash
useradd --system --shell /usr/sbin/nologin --home /home/ansel ansel
mkdir -p /home/ansel
chown ansel:ansel /home/ansel
chmod 750 /home/ansel
```

## Step 6 — upload the code

On your **local Windows machine** (in PowerShell):

```powershell
cd C:\Users\Zyntr\ansel
scp -r electron renderer server vendor package.json package-lock.json scripts root@ansel-chat.xyz:/home/ansel/
```

This copies the code, **not** `node_modules` (would take forever and
contain Windows-only binaries). On the server:

```bash
cd /home/ansel
npm install --omit=dev
# fix electron's path.txt bug (LF-only 12 bytes)
node scripts/fix-electron-path.js
chown -R ansel:ansel /home/ansel
```

The `fix-electron-path.js` script is a workaround for a known bug:
PowerShell's `Set-Content` writes CRLF, and the `electron` npm package
joins the install path with the file contents. Without the fix, you get
`Error: spawn ... ENOENT` when the app tries to start.

## Step 7 — start the relay as a systemd service

The relay listens only on `127.0.0.1:3000`. Apache will proxy to it.
Nothing exposes port 3000 to the internet directly.

```bash
cat > /etc/systemd/system/ansel-relay.service << 'EOF'
[Unit]
Description=ansel relay (zero-knowledge message router)
After=network.target

[Service]
Type=simple
User=ansel
Group=ansel
WorkingDirectory=/home/ansel
Environment=ANSEL_PORT=3000
Environment=ANSEL_HOST=127.0.0.1
Environment=ANSEL_RELAY_ORIGIN=https://ansel-chat.xyz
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

systemctl daemon-reload
systemctl enable ansel-relay     # auto-start at boot
systemctl start ansel-relay      # start now
systemctl status ansel-relay     # should be "active (running)"
```

Quick checks:

```bash
curl http://127.0.0.1:3000/healthz
# {"ok":true,"version":"0.3.0","started":12}

journalctl -u ansel-relay -n 20 --no-pager
# should show zero errors
```

If `curl` doesn't respond, the relay didn't start. Run
`journalctl -u ansel-relay -n 50` and read the error.

**Why the relay does not log to a file**: the app code is intentionally
silent. There is no log file, no access log, no message database. The
only thing that exists is what systemd captures in the journal, and we
write nothing to it on purpose. The relay stores envelopes only in RAM;
on restart, every pending message is gone.

## Step 8 — Apache vhost for the download page + relay proxy

```bash
mkdir -p /home/ansel/dist
chown ansel:ansel /home/ansel/dist
```

Create the vhost config:

```bash
cat > /etc/apache2/sites-available/ansel-chat.xyz.conf << 'EOF'
# ---- HTTP -> HTTPS redirect ----
<VirtualHost *:80>
    ServerName ansel-chat.xyz
    ServerAlias www.ansel-chat.xyz

    # Let's Encrypt challenge (certbot will edit this block)
    Include /etc/letsencrypt/options-ssl-apache.conf
    SSLCertificateFile      /etc/letsencrypt/live/ansel-chat.xyz/fullchain.pem
    SSLCertificateKeyFile   /etc/letsencrypt/live/ansel-chat.xyz/privkey.pem

    # Once certbot has set the certs, force HTTPS
    RewriteEngine On
    RewriteRule ^(.*)$ https://%{HTTP_HOST}$1 [R=301,L]
</VirtualHost>

# ---- HTTPS main vhost ----
<VirtualHost *:443>
    ServerName ansel-chat.xyz
    ServerAlias www.ansel-chat.xyz

    SSLEngine on
    SSLCertificateFile      /etc/letsencrypt/live/ansel-chat.xyz/fullchain.pem
    SSLCertificateKeyFile   /etc/letsencrypt/live/ansel-chat.xyz/privkey.pem

    # Modern TLS
    SSLProtocol all -SSLv2 -SSLv3 -TLSv1 -TLSv1.1
    SSLCipherSuite HIGH:!aNULL:!MD5
    SSLHonorCipherOrder on

    # Security headers
    Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
    Header always set X-Content-Type-Options "nosniff"
    Header always set X-Frame-Options "DENY"
    Header always set Referrer-Policy "no-referrer"

    # ---- Static download page + binaries ----
    DocumentRoot /home/ansel/dist
    <Directory /home/ansel/dist>
        Options -Indexes +FollowSymLinks
        AllowOverride None
        Require all granted
    </Directory>

    # Force browsers to download binaries (not open in browser)
    <FilesMatch "\.(exe|txt)$">
        Header set Content-Disposition "attachment"
    </FilesMatch>

    # ---- API: relay on 127.0.0.1:3000 ----
    ProxyPass        /healthz  http://127.0.0.1:3000/healthz
    ProxyPassReverse /healthz  http://127.0.0.1:3000/healthz

    ProxyPass        /inbox    http://127.0.0.1:3000/inbox
    ProxyPassReverse /inbox    http://127.0.0.1:3000/inbox

    ProxyPass        /group    http://127.0.0.1:3000/group
    ProxyPassReverse /group    http://127.0.0.1:3000/group

    ProxyPass        /group/msg http://127.0.0.1:3000/group/msg
    ProxyPassReverse /group/msg http://127.0.0.1:3000/group/msg

    # ---- WebSocket ----
    RewriteEngine On
    RewriteCond %{HTTP:Upgrade} =websocket [NC]
    RewriteRule ^/ws$  ws://127.0.0.1:3000/ws  [P,L]

    ProxyPass        /ws  ws://127.0.0.1:3000/ws
    ProxyPassReverse /ws  ws://127.0.0.1:3000/ws
</VirtualHost>
EOF
```

The `:80` block has TLS directives in it already because certbot will
fill them in. We have to reload the vhost **after** the certs exist
(step 9) for everything to work.

Don't enable the site yet — first we need TLS certs.

## Step 9 — Let's Encrypt (free TLS)

```bash
certbot --apache -d ansel-chat.xyz -d www.ansel-chat.xyz
```

Certbot will:
1. Ask for an email (for renewal notices)
2. Ask to agree to the terms
3. Issue a certificate for both `ansel-chat.xyz` and `www.ansel-chat.xyz`
4. Edit the Apache vhost to fill in the cert paths
5. Reload Apache

Test auto-renewal:

```bash
certbot renew --dry-run
```

A systemd timer (`certbot.timer`) auto-renews the cert. Nothing to do
after this step.

## Step 10 — enable the site and reload Apache

```bash
a2ensite ansel-chat.xyz.conf
apache2ctl -t       # syntax check, must say "Syntax OK"
systemctl reload apache2
```

If `apache2ctl -t` complains about TLS directives not finding certs,
the cert isn't there yet. Re-run step 9 and check the cert paths:

```bash
ls -la /etc/letsencrypt/live/ansel-chat.xyz/
# must show fullchain.pem and privkey.pem
```

**Important**: the default vhost `000-default.conf` still exists. It
listens on `*:80` and serves `/var/www/html`. Anything you reach via the
**raw server IP** (no `Host` header) lands there — including
`http://<server-ip>/phpmyadmin`. That continues to work, untouched.

## Step 11 — landing page (download buttons)

```bash
cat > /home/ansel/dist/index.html << 'EOF'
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
    <a class="btn" href="ansel-0.3.0-x64.exe">Download installer</a>
    <a class="btn" href="ansel-0.3.0-portable.exe">Download portable</a>
  </p>
  <p class="small">Windows will warn "Unknown publisher" — verify the
    SHA-256 checksum below before installing.</p>
  <p class="small">checksums: <a href="SHA256SUMS">SHA256SUMS</a></p>
</body>
</html>
EOF
chown ansel:ansel /home/ansel/dist/index.html
```

## Step 12 — build the Windows .exe (on your local PC, not the server)

The `.exe` is built with electron-builder, which is **Windows-only by
design**. Build on your local Windows PC.

```powershell
# on your local Windows PC, in C:\Users\Zyntr\ansel
npm install
$env:ANSEL_RELAY_URL = "wss://ansel-chat.xyz/ws"
npm run dist
```

The relay URL is **baked into the binary at build time**. If you ever
change `ansel-chat.xyz`, rebuild and re-upload.

You'll get two files in `dist/`:

- `ansel-0.3.0-x64.exe` — NSIS installer
- `ansel-0.3.0-portable.exe` — single file, no install

Upload them to the server:

```powershell
scp dist\ansel-0.3.0-x64.exe       root@ansel-chat.xyz:/home/ansel/dist/
scp dist\ansel-0.3.0-portable.exe  root@ansel-chat.xyz:/home/ansel/dist/
```

## Step 13 — SHA-256 checksums

On the local PC:

```powershell
cd dist
Get-FileHash ansel-0.3.0-x64.exe       | Out-File SHA256SUMS -Encoding utf8
Get-FileHash ansel-0.3.0-portable.exe  | Out-File SHA256SUMS -Append -Encoding utf8
scp SHA256SUMS root@ansel-chat.xyz:/home/ansel/dist/
```

On the server, check that the file is in place:

```bash
ls -la /home/ansel/dist/
cat /home/ansel/dist/SHA256SUMS
```

Users verify their download with PowerShell:

```powershell
Get-FileHash ansel-0.3.0-x64.exe
# compare to the value in https://ansel-chat.xyz/SHA256SUMS
```

## Step 14 — verify everything works

From anywhere:

```bash
# 1. Landing page
curl -I https://ansel-chat.xyz/
# HTTP/2 200

# 2. Health check (proxied to the relay)
curl https://ansel-chat.xyz/healthz
# {"ok":true,"version":"0.3.0","started":42}

# 3. WebSocket handshake
curl -i -N -H "Connection: Upgrade" -H "Upgrade: websocket" \
     -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
     -H "Sec-WebSocket-Version: 13" \
     https://ansel-chat.xyz/ws
# HTTP/1.1 101 Switching Protocols
```

Open `https://ansel-chat.xyz/` in a browser. The download page should
show. Download the installer, run it. The app starts, "New identity" is
the default tab.

## Step 15 — first test with a friend

1. You start the app, hit **New identity**, write down the 12 words.
2. Click the `⌘` button in the topbar — your public key is shown.
3. Copy the 43-character **public key** (not the seed) and send it to
   your friend over Signal, mail, anything.
4. Friend installs the app, pastes your public key into the contact
   form, writes the first message. You receive it in real time.

If both clients are online, messages appear within a second. If one is
offline, the inbox holds the message (in RAM on the relay) until they
come back. When the relay restarts, pending messages are gone.

---

## Daily operations

### Where things live

```
/home/ansel/                      # project root
  server/index.js                 # the relay
  renderer/, electron/            # client code (not used by the server directly)
  dist/                           # landing page + .exe + SHA256SUMS
  node_modules/
  scripts/fix-electron-path.js    # post-install workaround

/etc/systemd/system/ansel-relay.service
/etc/apache2/sites-available/ansel-chat.xyz.conf
/etc/apache2/conf-enabled/phpmyadmin.conf   # DO NOT TOUCH
/etc/letsencrypt/live/ansel-chat.xyz/       # TLS certs
```

### Check the relay

```bash
systemctl status ansel-relay       # is it running?
journalctl -u ansel-relay -n 30    # last 30 lines
journalctl -u ansel-relay -f       # live follow
```

The relay writes **no log files, no database, no message history**. The
journal entries you see are mostly empty (we set `StandardOutput=null`).
Errors do land in the journal; the absence of errors is the expected
state.

### Restart the relay

```bash
systemctl restart ansel-relay
```

Restarting wipes the in-memory inbox. Pending offline messages are
gone. (See "Trade-offs" below.)

### Update the app (.exe)

```powershell
# on your local PC
$env:ANSEL_RELAY_URL = "wss://ansel-chat.xyz/ws"
npm run dist
scp dist\ansel-0.3.1-x64.exe       root@ansel-chat.xyz:/home/ansel/dist/
scp dist\ansel-0.3.1-portable.exe  root@ansel-chat.xyz:/home/ansel/dist/
scp dist\SHA256SUMS                root@ansel-chat.xyz:/home/ansel/dist/
```

The app does not auto-update. Tell users the new version is on the
download page.

### Update the relay (server code)

```bash
cd /home/ansel
# (git pull or scp new files from local)
npm install --omit=dev
systemctl restart ansel-relay
systemctl status ansel-relay
```

### Health check from your laptop

```bash
curl https://ansel-chat.xyz/healthz
```

Hook this to UptimeRobot, Healthchecks.io, or a cronjob with mailto.

---

## Trade-offs you should know about

The relay is **RAM-only** by design. That means:

- If the relay restarts (crash, update, server reboot), every pending
  offline message is lost. The sender and recipient see no error — the
  next time they come online, they don't get the message.
- This is intentional. A persistent server-side queue would mean the
  server has your message history. That breaks zero-knowledge.
- For important messages, the sender should retry if the recipient
  doesn't acknowledge.
- The **client-side vault** (`vault.dat` in the user's app data) does
  keep chat history per device, encrypted with the user's seed. So
  the same user, on the same device, sees their old chats after a
  restart of the app.

If a recipient is offline for days, the relay restarts, and the
sender's message never arrived — that's the trade-off you accepted when
you chose "nix wird auf dem Server gespeichert".

---

## Configuration

Edit `/etc/systemd/system/ansel-relay.service`, then `systemctl daemon-reload && systemctl restart ansel-relay`.

| Env var | Default | What it does |
|---|---|---|
| `ANSEL_PORT` | `3000` | Port the relay listens on (local) |
| `ANSEL_HOST` | `127.0.0.1` | Bind address. Use `127.0.0.1` — never expose this port to the internet |
| `ANSEL_RELAY_ORIGIN` | empty | Must be `https://ansel-chat.xyz` so the CORS and WebSocket origin checks pass |
| `NODE_ENV` | `production` | Set to anything else for verbose debug logging |

The relay is intentionally minimal. Adding a database, request logging,
or any persistent storage would break the zero-knowledge guarantee.

---

## Threat model

**The relay cannot see**:
- Message content (end-to-end encrypted with Ed25519 + X25519 + AEAD)
- Sender or recipient identity (only 22-char addresses derived from public keys)
- The seed phrase or any private key
- Chat history (not stored)

**The relay can see** (as a network operator):
- Client IP addresses
- Connection times
- Byte volume per address
- That two addresses are talking (timing analysis)

This is the same as running a mail server, XMPP server, or Matrix
homeserver. The cryptography is the same model as Session, Matrix, and
Signal — the relay is a router, not a reader.

**The server host should**:
- Keep the system updated (`apt update && apt upgrade` monthly)
- Keep the firewall on
- Use a strong SSH key (no password login)
- Watch disk space and RAM

**The server host should NOT**:
- Add a database
- Add request logging
- Add analytics
- Add a UI to read messages
- Run this on a server where you don't trust the OS image

If you add any of those, the relay is no longer zero-knowledge.

---

## License

MIT. See `LICENSE.txt` in the project.
