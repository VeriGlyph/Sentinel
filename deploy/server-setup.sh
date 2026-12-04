#!/usr/bin/env bash
# Prepares a fresh Ubuntu 24.04 host to run Sentinel under Docker Compose.
#
# Usage (as a user with sudo), from a checkout that holds the other files in
# this directory:
#   sudo bash server-setup.sh --admin-user NAME --admin-key-file PATH \
#        --deploy-key-file PATH [--upgrade]
#
# Safe to re-run on a live host. It installs Docker from Docker's apt
# repository, creates an admin login (sudo with a password) and a `deploy` user
# for Compose, turns off SSH password and root logins, enables the firewall,
# fail2ban, unattended security upgrades and Docker log rotation, and sets up
# /opt/sentinel: the deploy command and its forced-command key, the backups and
# TLS directories, a private key and CSR for the origin certificate, and the
# Cloudflare-only restriction on the published web ports.
#
# Installed packages are upgraded only with --upgrade, because an upgrade can
# replace docker-ce or containerd and restart every container.
#
# The log goes to /var/log/sentinel-setup/, which survives a reboot.
set -euo pipefail

ADMIN_USER=""
ADMIN_KEY_FILE=""
DEPLOY_KEY_FILE=""
DEPLOY_USER="deploy"
APP_DIR="/opt/sentinel"
ORIGIN_HOST="sentinel.veriglyph.io"
UPGRADE=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [ $# -gt 0 ]; do
  case "$1" in
    --admin-user) ADMIN_USER="$2"; shift 2 ;;
    --admin-key-file) ADMIN_KEY_FILE="$2"; shift 2 ;;
    --deploy-key-file) DEPLOY_KEY_FILE="$2"; shift 2 ;;
    --upgrade) UPGRADE=1; shift ;;
    --origin-host) ORIGIN_HOST="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
[ -n "$ADMIN_USER" ] && [ -s "$ADMIN_KEY_FILE" ] && [ -s "$DEPLOY_KEY_FILE" ] || { echo "--admin-user, --admin-key-file and --deploy-key-file are required" >&2; exit 2; }
ssh-keygen -lf "$ADMIN_KEY_FILE" >/dev/null || { echo "$ADMIN_KEY_FILE is not an OpenSSH public key" >&2; exit 2; }
ssh-keygen -lf "$DEPLOY_KEY_FILE" >/dev/null || { echo "$DEPLOY_KEY_FILE is not an OpenSSH public key" >&2; exit 2; }
for f in sentinel-deploy sentinel-firewall sentinel-firewall.service; do
  [ -s "$SCRIPT_DIR/$f" ] || { echo "$SCRIPT_DIR/$f is missing; run this script from a full checkout" >&2; exit 2; }
done
[[ $ORIGIN_HOST =~ ^[a-z0-9.-]+$ ]] || { echo "invalid --origin-host" >&2; exit 2; }

install -d -m 0750 -o root -g root /var/log/sentinel-setup
exec > >(tee -a "/var/log/sentinel-setup/server-setup-$(date -u +%Y%m%dT%H%M%SZ).log") 2>&1

# shellcheck source=/dev/null
. /etc/os-release
[ "${VERSION_ID:-}" = "24.04" ] || echo "warning: written for Ubuntu 24.04, found ${PRETTY_NAME:-unknown}" >&2

export DEBIAN_FRONTEND=noninteractive
log() { printf '\n== %s\n' "$*"; }

log "packages"
apt-get update -q
if [ "$UPGRADE" -eq 1 ]; then
  apt-get -y -q -o Dpkg::Options::=--force-confold upgrade
fi
apt-get -y -q install ca-certificates curl git openssl ufw fail2ban unattended-upgrades

log "docker"
if ! command -v docker >/dev/null; then
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get -y -q install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
daemon_json='{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" }
}'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$daemon_json" ]; then
  mkdir -p /etc/docker
  printf '%s\n' "$daemon_json" > /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null

log "admin user $ADMIN_USER"
id "$ADMIN_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$ADMIN_USER"
usermod -aG sudo "$ADMIN_USER"
install -d -m 700 -o "$ADMIN_USER" -g "$ADMIN_USER" "/home/$ADMIN_USER/.ssh"
auth="/home/$ADMIN_USER/.ssh/authorized_keys"
touch "$auth"
if ! grep -qxF "$(cat "$ADMIN_KEY_FILE")" "$auth"; then
  # An existing file may lack a final newline; appending would join two keys.
  if [ -s "$auth" ] && [ -n "$(tail -c1 "$auth")" ]; then echo >> "$auth"; fi
  cat "$ADMIN_KEY_FILE" >> "$auth"
fi
chown "$ADMIN_USER:$ADMIN_USER" "$auth"
chmod 600 "$auth"

log "deploy user"
id "$DEPLOY_USER" >/dev/null 2>&1 || adduser --disabled-password --gecos "" "$DEPLOY_USER"
usermod -aG docker "$DEPLOY_USER"
install -d -m 750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$APP_DIR"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$APP_DIR/backups" "$APP_DIR/tls"

log "deploy command and key"
install -m 0755 -o root -g root "$SCRIPT_DIR/sentinel-deploy" /usr/local/bin/sentinel-deploy
# The forced command is the boundary only against the CI key: that key cannot
# open a shell or run anything else. The deploy account itself is root-equivalent
# through the docker group, and a shell as deploy could rename its own ~/.ssh or
# edit ~/.bashrc. Root-owned files here keep the key file from being changed by
# a stray process. Only the first line of the key file is used.
install -d -m 0755 -o root -g root "/home/$DEPLOY_USER/.ssh"
read -r key_type key_blob key_comment < "$DEPLOY_KEY_FILE"
tmp_auth="$(mktemp)"
printf 'restrict,command="/usr/local/bin/sentinel-deploy" %s %s %s\n' "$key_type" "$key_blob" "$key_comment" > "$tmp_auth"
ssh-keygen -lf "$tmp_auth" >/dev/null || { rm -f "$tmp_auth"; echo "could not build authorized_keys for $DEPLOY_USER" >&2; exit 1; }
install -m 0644 -o root -g root "$tmp_auth" "/home/$DEPLOY_USER/.ssh/authorized_keys"
rm -f "$tmp_auth"

log "environment file"
if [ -f "$APP_DIR/repo/.env" ] && [ ! -e "$APP_DIR/.env" ]; then
  mv "$APP_DIR/repo/.env" "$APP_DIR/.env"
  echo "moved $APP_DIR/repo/.env to $APP_DIR/.env"
elif [ -f "$APP_DIR/repo/.env" ]; then
  echo "warning: both $APP_DIR/.env and $APP_DIR/repo/.env exist; leaving the old one in place" >&2
fi
if [ -f "$APP_DIR/.env" ]; then
  chown "$DEPLOY_USER:$DEPLOY_USER" "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  grep -q '^DOMAIN=' "$APP_DIR/.env" || echo "warning: $APP_DIR/.env has no DOMAIN" >&2
else
  echo "note: $APP_DIR/.env does not exist yet; create it (mode 600, owned by $DEPLOY_USER) before the first deploy"
fi

log "origin TLS key and CSR"
tls_key="$APP_DIR/tls/origin.key"
tls_csr="$APP_DIR/tls/origin.csr"
if [ ! -e "$tls_key" ]; then
  ( umask 077; openssl ecparam -genkey -name prime256v1 -noout -out "$tls_key" )
  echo "generated a new origin private key (not shown)"
fi
chown "$DEPLOY_USER:$DEPLOY_USER" "$tls_key"
chmod 600 "$tls_key"
if [ ! -e "$tls_csr" ]; then
  openssl req -new -key "$tls_key" -subj "/CN=$ORIGIN_HOST" -addext "subjectAltName=DNS:$ORIGIN_HOST" -out "$tls_csr"
  chown "$DEPLOY_USER:$DEPLOY_USER" "$tls_csr"
  chmod 644 "$tls_csr"
fi
if [ -s "$APP_DIR/tls/origin.pem" ]; then
  # sentinel-deploy compares the served certificate with this file as the deploy user.
  chown "$DEPLOY_USER:$DEPLOY_USER" "$APP_DIR/tls/origin.pem"
  chmod 644 "$APP_DIR/tls/origin.pem"
else
  echo "note: $APP_DIR/tls/origin.pem is not installed yet; paste $tls_csr into Cloudflare and save the certificate there"
fi

log "sshd"
cat > /etc/ssh/sshd_config.d/10-sentinel.conf <<'EOF'
# Earlier files win in sshd_config.d, so this overrides 50-cloud-init.conf.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
X11Forwarding no
MaxAuthTries 3
EOF
# 24.04 starts sshd from ssh.socket; /run/sshd exists only while ssh.service
# runs, and sshd -t needs it. A stopped ssh.service reads the new file when the
# socket next starts it.
install -d -m 0755 /run/sshd
sshd -t
systemctl try-reload-or-restart ssh
sshd -T | grep -Ei '^(passwordauthentication|kbdinteractiveauthentication|permitrootlogin|x11forwarding|maxauthtries) '

log "firewall"
grep -qi '^IPV6=yes' /etc/default/ufw || { echo "IPV6=yes is not set in /etc/default/ufw; the IPv6 rules would not apply" >&2; exit 1; }
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw --force enable >/dev/null
ufw status verbose

log "web ports restricted to Cloudflare"
# Cloudflare publishes its ranges at these URLs. A failed download keeps the
# ranges already on disk; a first run without ranges stops here.
install -d -m 0755 -o root -g root /etc/sentinel
fetch_ranges() {
  local family="$1" min="$2" dest="/etc/sentinel/cloudflare-ips-$1" tmp
  tmp="$(mktemp)"
  # Cloudflare's files have no trailing newline; normalise before validating.
  # shellcheck disable=SC1003
  if curl -fsS --max-time 30 "https://www.cloudflare.com/ips-$family" | tr -d '\r' | sed -e '$a\' > "$tmp" \
     && [ "$(grep -cE '^[0-9a-fA-F:.]+/[0-9]+$' "$tmp")" -ge "$min" ] \
     && ! grep -qvE '^[0-9a-fA-F:.]+/[0-9]+$' "$tmp"; then
    install -m 0644 -o root -g root "$tmp" "$dest"
  elif [ -s "$dest" ]; then
    echo "warning: could not refresh Cloudflare $family ranges; keeping $dest" >&2
  else
    rm -f "$tmp"
    echo "could not fetch Cloudflare $family ranges and none are on disk" >&2
    exit 1
  fi
  rm -f "$tmp"
}
fetch_ranges v4 5
fetch_ranges v6 3
# Docker-published ports bypass ufw for IPv4 (handled by the DOCKER-USER rules
# below), but connections that arrive over IPv6 are served by docker-proxy
# through the INPUT chain, which ufw does filter. Allow only Cloudflare there
# and drop the blanket web rules.
for f in /etc/sentinel/cloudflare-ips-v4 /etc/sentinel/cloudflare-ips-v6; do
  while IFS= read -r net || [ -n "$net" ]; do
    ufw allow proto tcp from "$net" to any port 80,443 comment sentinel-cloudflare >/dev/null
  done < "$f"
done
# Remove tagged allows for ranges Cloudflare no longer lists.
while IFS= read -r old; do
  grep -qxF "$old" /etc/sentinel/cloudflare-ips-v4 /etc/sentinel/cloudflare-ips-v6 \
    || ufw --force delete allow proto tcp from "$old" to any port 80,443 >/dev/null
done < <(ufw show added | sed -n "s/^ufw allow from \([^ ]*\) to any port 80,443 proto tcp comment 'sentinel-cloudflare'\$/\1/p")
ufw --force delete allow 80/tcp >/dev/null 2>&1 || true
ufw --force delete allow 443/tcp >/dev/null 2>&1 || true
install -m 0755 -o root -g root "$SCRIPT_DIR/sentinel-firewall" /usr/local/sbin/sentinel-firewall
install -m 0644 -o root -g root "$SCRIPT_DIR/sentinel-firewall.service" /etc/systemd/system/sentinel-firewall.service
cat > /etc/logrotate.d/sentinel-deploy <<EOF2
$APP_DIR/deploy.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
  copytruncate
  su $DEPLOY_USER $DEPLOY_USER
}
EOF2
systemctl daemon-reload
systemctl enable sentinel-firewall.service >/dev/null
systemctl restart sentinel-firewall.service
iptables -S DOCKER-USER
if [ -n "$(ip -6 addr show scope global)" ]; then ip6tables -S DOCKER-USER; fi

log "fail2ban"
# The packaged sshd filter matches the journal unit sshd.service; Ubuntu's unit is ssh.service.
cat > /etc/fail2ban/jail.d/sshd-ubuntu.local <<'EOF'
[sshd]
enabled = true
backend = systemd
journalmatch = _SYSTEMD_UNIT=ssh.service + _COMM=sshd
EOF
systemctl enable fail2ban >/dev/null
systemctl restart fail2ban
for _ in 1 2 3 4 5 6 7 8 9 10; do
  fail2ban-client status sshd >/dev/null 2>&1 && break
  sleep 1
done
fail2ban-client status sshd

log "unattended upgrades"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
systemctl enable --now unattended-upgrades >/dev/null

log "done"
docker --version
docker compose version
[ -f /var/run/reboot-required ] && echo "a reboot is required to finish package upgrades"
exit 0
