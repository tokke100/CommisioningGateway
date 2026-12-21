#!/usr/bin/env bash
# Commissioning Gateway — installation on Raspberry Pi OS Lite (64-bit, Bookworm/Trixie).
# Run as root from the copied folder:  sudo bash pi/install.sh
#
# Optional environment variables (otherwise the script asks):
#   SSID=COMGW  PSK=<16-63 chars>  COUNTRY=<ISO 3166 code, e.g. BE, NL, DE, US>
#
# What it does (everything becomes active only after the reboot, so your SSH session over Wi-Fi stays up):
#   - packages: nodejs, hostapd, dnsmasq, iw, nftables (internet needed during installation)
#   - system user 'commgw' without login, code in /opt/commgw, config in /etc/commgw
#   - wlan0 = access point 10.42.0.1/24 (hostapd WPA2, dnsmasq DHCP only, no gateway, no DNS)
#   - eth0 = managed by the service (no DHCP client, no avahi, no IPv6)
#   - no routing: ip_forward=0, nftables forward = drop, web/SSH only via wlan0
#   - systemd service not as root: CAP_NET_BIND_SERVICE + CAP_NET_ADMIN
# Read-only overlay: separately, with pi/overlay.sh on (only once everything works).
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP=/opt/commgw
ETC=/etc/commgw
DATA=/var/lib/commgw
AP_IP=10.42.0.1

die() { echo "ERROR: $*" >&2; exit 1; }
info() { echo; echo "== $*"; }

[ "$(id -u)" -eq 0 ] || die "run with sudo: sudo bash pi/install.sh"
[ -f "$SRC/service/server.js" ] && [ -f "$SRC/web/index.html" ] || die "service/ or web/ not found next to pi/ ($SRC)"
grep -q $'\r' "$SRC"/pi/*.sh && die "Windows line endings: first run  sed -i 's/\r\$//' pi/*.sh"
. /etc/os-release
echo "System: $PRETTY_NAME ($(uname -m))"

# ---------- Wi-Fi settings ----------
SSID="${SSID:-}"
if [ -z "$SSID" ]; then read -r -p "Access point SSID [COMGW]: " SSID; SSID="${SSID:-COMGW}"; fi
[[ "$SSID" =~ ^[A-Za-z0-9_-]{1,32}$ ]] || die "SSID: letters, digits, - and _ only (max. 32)"
PSK="${PSK:-}"
if [ -z "$PSK" ]; then
  read -r -s -p "Wi-Fi password (min. 16 characters, empty = generate a strong password): " PSK; echo
  if [ -z "$PSK" ]; then PSK="$(tr -dc 'A-HJ-NP-Za-km-z2-9' </dev/urandom | head -c 20)"; GENERATED=1; fi
fi
[ "${#PSK}" -ge 16 ] && [ "${#PSK}" -le 63 ] || die "password must be 16 to 63 characters long"
COUNTRY="${COUNTRY:-}"
if [ -z "$COUNTRY" ]; then
  CUR="$(iw reg get 2>/dev/null | sed -n 's/^country \([A-Z0-9][A-Z0-9]\):.*/\1/p' | head -1 || true)"
  [ "$CUR" = "00" ] && CUR=""
  read -r -p "Wi-Fi country code (ISO 3166, e.g. BE, NL, DE, US)${CUR:+ [$CUR]}: " COUNTRY; COUNTRY="${COUNTRY:-$CUR}"
fi
COUNTRY="$(echo "$COUNTRY" | tr '[:lower:]' '[:upper:]')"
[[ "$COUNTRY" =~ ^[A-Z]{2}$ ]] || die "country code: two letters (ISO 3166), e.g. BE"

# ---------- packages ----------
info "Installing packages (internet needed)"
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs hostapd dnsmasq iw nftables
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || die "Node.js $NODE_MAJOR is too old (min. 18)"
echo "Node.js $(node -v)"

# ---------- user, code, config ----------
info "Service user and files"
id commgw >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin commgw
mkdir -p "$APP" "$ETC" "$DATA"
rm -rf "$APP/web" "$APP/service"
cp -r "$SRC/web" "$SRC/service" "$APP/"
rm -f "$APP/service/config.json"
chown -R root:root "$APP"; chmod -R a+rX,go-w "$APP"
chown commgw:commgw "$DATA"; chmod 750 "$DATA"
if [ ! -f "$ETC/config.json" ]; then
  sed -e "s/\"ssid\": \"[^\"]*\"/\"ssid\": \"$SSID\"/" -e "s/\"wifiSecurity\": \"[^\"]*\"/\"wifiSecurity\": \"WPA2-PSK (CCMP)\"/" \
    "$SRC/service/config.pi.example.json" > "$ETC/config.json"
fi
chmod 644 "$ETC/config.json"

# ---------- NetworkManager / dhcpcd: do not manage wlan0 and eth0 ----------
info "Network: wlan0 = access point, eth0 = service"
if [ -d /etc/NetworkManager ]; then
  mkdir -p /etc/NetworkManager/conf.d
  cat > /etc/NetworkManager/conf.d/90-commgw.conf <<'EOF'
# Commissioning Gateway: NetworkManager must not manage wlan0 (AP) and eth0 (device)
[keyfile]
unmanaged-devices=interface-name:wlan0;interface-name:eth0
EOF
fi
if [ -f /etc/dhcpcd.conf ] && ! grep -q '^denyinterfaces wlan0 eth0' /etc/dhcpcd.conf; then echo 'denyinterfaces wlan0 eth0' >> /etc/dhcpcd.conf; fi
command -v raspi-config >/dev/null && raspi-config nonint do_wifi_country "$COUNTRY" || true

# network mode at boot (AP or home Wi-Fi) + hostapd/dnsmasq only in AP mode: pi/commgw-net-up.sh
bash "$SRC/pi/home-wifi.sh" base

# ---------- hostapd (WPA2-PSK; WPA3-SAE in AP mode is not reliable on the Pi 3) ----------
cat > /etc/hostapd/hostapd.conf <<EOF
# Commissioning Gateway access point — no uplink
interface=wlan0
driver=nl80211
ssid=$SSID
country_code=$COUNTRY
ieee80211d=1
hw_mode=g
channel=6
wmm_enabled=1
auth_algs=1
wpa=2
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
wpa_passphrase=$PSK
ap_isolate=1
max_num_sta=4
ignore_broadcast_ssid=0
EOF
chmod 600 /etc/hostapd/hostapd.conf
[ -f /etc/default/hostapd ] && sed -i 's|^#\?DAEMON_CONF=.*|DAEMON_CONF="/etc/hostapd/hostapd.conf"|' /etc/default/hostapd || true

# ---------- dnsmasq: DHCP for the phone only, no DNS, no gateway ----------
cat > /etc/dnsmasq.d/commgw.conf <<EOF
# Commissioning Gateway: DHCP for Wi-Fi clients (phone). No DNS (port=0), no router, wlan0 only.
interface=wlan0
bind-interfaces
port=0
dhcp-range=10.42.0.10,10.42.0.20,255.255.255.0,4h
dhcp-option=option:router
dhcp-option=option:dns-server
dhcp-authoritative
EOF
# Debian already loads /etc/dnsmasq.d via /etc/default/dnsmasq (no extra conf-dir: duplicate dhcp-range = error)

# ---------- no routing, no IPv6 ----------
cat > /etc/sysctl.d/90-commgw.conf <<'EOF'
# Commissioning Gateway: never route between wlan0 and eth0
net.ipv4.ip_forward=0
net.ipv6.conf.all.forwarding=0
net.ipv6.conf.all.disable_ipv6=1
net.ipv6.conf.default.disable_ipv6=1
EOF

# ---------- avahi on wlan0 only ----------
if [ -f /etc/avahi/avahi-daemon.conf ]; then
  sed -i -e 's/^#\?allow-interfaces=.*/allow-interfaces=wlan0/' /etc/avahi/avahi-daemon.conf
  grep -q '^allow-interfaces=wlan0' /etc/avahi/avahi-daemon.conf || sed -i '/^\[server\]/a allow-interfaces=wlan0' /etc/avahi/avahi-daemon.conf
fi

# ---------- firewall (nftables) ----------
info "Firewall"
cat > /etc/nftables.conf <<'EOF'
#!/usr/sbin/nft -f
# Commissioning Gateway: web and SSH only via wlan0, on eth0 only BOOTP/DHCP and CIP; forward = drop
flush ruleset
table inet commgw {
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    iifname "wlan0" udp dport { 67, 68, 5353 } accept
    iifname "wlan0" tcp dport { 22, 80, 8080, 8443 } accept
    iifname "wlan0" icmp type echo-request accept
    iifname "eth0" udp dport { 67, 68 } accept
    iifname "eth0" udp sport 44818 accept
    iifname "eth0" icmp type { echo-reply, destination-unreachable } accept
  }
  chain forward {
    type filter hook forward priority 0; policy drop;
  }
  chain output {
    type filter hook output priority 0; policy accept;
  }
}
EOF

# ---------- service ----------
info "systemd service"
cat > /etc/systemd/system/commgw.service <<EOF
[Unit]
Description=Commissioning Gateway (BOOTP/DHCP + CIP)
After=commgw-net.service hostapd.service
Requires=commgw-net.service

[Service]
User=commgw
Group=commgw
ExecStart=/usr/bin/node $APP/service/server.js --config $ETC/config.json
Restart=always
RestartSec=3
AmbientCapabilities=CAP_NET_BIND_SERVICE CAP_NET_ADMIN
CapabilityBoundingSet=CAP_NET_BIND_SERVICE CAP_NET_ADMIN
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=$DATA
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_UNIX AF_NETLINK
LockPersonality=yes

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl unmask hostapd >/dev/null 2>&1 || true
systemctl enable commgw-net.service hostapd.service dnsmasq.service nftables.service commgw.service
# systemd-timesyncd has nothing to do without internet; the clock comes from the phone (in the service)

info "Done"
echo "SSID:       $SSID"
echo "Country:    $COUNTRY"
if [ "${GENERATED:-0}" = 1 ]; then echo "Password:   $PSK   (write it down now; also in /etc/hostapd/hostapd.conf, root only)"; fi
echo "Web UI:     http://$AP_IP/   (after the reboot, connected to the gateway's Wi-Fi)"
echo "SSH:        ssh $(logname 2>/dev/null || echo user)@$AP_IP   (only via the gateway's Wi-Fi)"
echo
echo "Reboot now with:  sudo reboot"
echo "Note: after the reboot the Pi is NO LONGER a Wi-Fi client; your current SSH connection will drop."
echo "Develop at home without switching Wi-Fi:  sudo bash pi/home-wifi.sh on"
echo "Once everything works, enable the read-only overlay:  sudo bash pi/overlay.sh on"
