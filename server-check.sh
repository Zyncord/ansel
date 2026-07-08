#!/bin/bash
# ansel/server-check.sh
# Run this on your vServer to detect what's installed.
# Output: a quick overview of Apache, mod_proxy, FiveM, Node, ports.
# Just paste the output back to me.

echo "=== OS ==="
cat /etc/os-release | head -5
echo ""

echo "=== Apache version + modules ==="
apache2 -v 2>&1 || httpd -v 2>&1
echo "--- loaded modules (looking for proxy / websocket) ---"
apache2ctl -M 2>&1 | grep -iE "proxy|wstunnel|ssl|rewrite" || httpd -M 2>&1 | grep -iE "proxy|wstunnel|ssl|rewrite"
echo ""

echo "=== Node + npm ==="
node --version 2>&1
npm --version 2>&1
echo ""

echo "=== FiveM process ==="
ps -ef | grep -iE "fivem|fxserver" | grep -v grep
echo ""

echo "=== Listening ports ==="
ss -tlnp 2>/dev/null | head -20
echo ""

echo "=== Where Apache serves from ==="
apache2ctl -S 2>&1 | head -20 || httpd -S 2>&1 | head -20
echo ""

echo "=== Available domains / vhosts ==="
ls -la /etc/apache2/sites-enabled/ 2>/dev/null || ls -la /etc/httpd/conf.d/ 2>/dev/null
echo ""

echo "=== mod_proxy_wstunnel file check ==="
find / -name "mod_proxy_wstunnel*" 2>/dev/null | head -3
echo ""

echo "=== Disk space + RAM ==="
df -h / | head -3
free -h | head -2
