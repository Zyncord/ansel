#!/bin/bash
# Run on the server to figure out where phpMyAdmin is and what Apache vhosts exist.

echo "=== Apache enabled sites ==="
ls -la /etc/apache2/sites-enabled/ 2>/dev/null
echo ""
echo "=== Apache enabled mods (looking for php, proxy) ==="
apache2ctl -M 2>&1 | grep -iE "php|proxy|wstunnel" | sort
echo ""
echo "=== Any vhost that mentions phpmyadmin ==="
grep -ril "phpmyadmin\|phpMyAdmin" /etc/apache2/ 2>/dev/null
echo ""
echo "=== /var/www contents ==="
ls -la /var/www/ 2>/dev/null
echo ""
echo "=== /home contents ==="
ls -la /home/ 2>/dev/null
echo ""
echo "=== /etc/apache2/sites-available/ ==="
ls -la /etc/apache2/sites-available/ 2>/dev/null
echo ""
echo "=== check if /etc/apache2/conf-enabled/ has anything ==="
ls -la /etc/apache2/conf-enabled/ 2>/dev/null
echo ""
echo "=== Quick port scan for common web ports ==="
for p in 80 443 8080 8081 8443 9090 3306; do
  if ss -tln "sport = :$p" 2>/dev/null | grep -q ":$p"; then
    echo "  $p: LISTENING"
  fi
done
echo ""
echo "=== Any .htaccess in /var/www? ==="
find /var/www -name ".htaccess" 2>/dev/null
echo ""
echo "=== whereis phpmyadmin ==="
which phpmyadmin 2>/dev/null
ls -la /usr/share/phpmyadmin/ 2>/dev/null | head -3
ls -la /var/www/html/ 2>/dev/null
