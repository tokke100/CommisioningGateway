#!/usr/bin/env bash
# Commissioning Gateway — development mode on your home Wi-Fi.
#   sudo bash pi/home-wifi.sh on       install the network selection + ask for the home Wi-Fi SSID/password
#   sudo bash pi/home-wifi.sh off      remove the home profile (the Pi then always starts as access point)
#   sudo bash pi/home-wifi.sh status   current mode and profile
#   sudo bash pi/home-wifi.sh base     only install the network selection (used by install.sh and update.ps1)
#
# At boot /usr/local/sbin/commgw-net-up decides: home Wi-Fi visible + no cable in eth0 -> client on the
# home Wi-Fi with eth0 OFF; otherwise access point as in the field. Switching = reboot.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CON=commgw-home
die() { echo "ERROR: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run with sudo: sudo bash pi/home-wifi.sh ${1:-status}"
grep -q $'\r' "$SRC/pi/commgw-net-up.sh" && die "Windows line endings: first run  sed -i 's/\r\$//' pi/*.sh"

base() {
  install -m 755 "$SRC/pi/commgw-net-up.sh" /usr/local/sbin/commgw-net-up
  cat > /etc/systemd/system/commgw-net.service <<'EOF'
[Unit]
Description=Commissioning Gateway - network mode (AP or home Wi-Fi) and interfaces
Before=hostapd.service dnsmasq.service commgw.service
After=sys-subsystem-net-devices-wlan0.device NetworkManager.service
Wants=sys-subsystem-net-devices-wlan0.device NetworkManager.service

[Service]
Type=oneshot
RemainAfterExit=yes
TimeoutStartSec=120
ExecStart=/usr/local/sbin/commgw-net-up

[Install]
WantedBy=multi-user.target
EOF
  # access point and DHCP for the phone only in AP mode (never hand out DHCP on the home network)
  for u in hostapd dnsmasq; do
    mkdir -p "/etc/systemd/system/$u.service.d"
    printf '[Unit]\n# Commissioning Gateway: AP mode only\nConditionPathExists=/run/commgw/ap\n' > "/etc/systemd/system/$u.service.d/commgw.conf"
  done
  # firewall: DHCP client (68) and mDNS (5353, commgw.local) on wlan0
  if [ -f /etc/nftables.conf ] && grep -q 'iifname "wlan0" udp dport 67 accept' /etc/nftables.conf; then
    sed -i 's/iifname "wlan0" udp dport 67 accept/iifname "wlan0" udp dport { 67, 68, 5353 } accept/' /etc/nftables.conf
  fi
  systemctl daemon-reload
  systemctl enable commgw-net.service >/dev/null
}

case "${1:-status}" in
  base)
    base ;;
  on)
    command -v nmcli >/dev/null || die "NetworkManager (nmcli) not found"
    base
    read -r -p "Home Wi-Fi SSID: " SSID
    [ -n "$SSID" ] || die "SSID is empty"
    read -r -s -p "Home Wi-Fi password: " PSK; echo
    [ "${#PSK}" -ge 8 ] || die "password too short"
    nmcli connection delete "$CON" >/dev/null 2>&1 || true
    nmcli connection add type wifi ifname wlan0 con-name "$CON" ssid "$SSID" \
      connection.autoconnect no wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$PSK" \
      ipv4.method auto ipv6.method disabled >/dev/null
    echo "Profile '$CON' for '$SSID' created."
    echo "Reboot (sudo reboot) without a cable in eth0: the Pi connects to '$SSID'."
    echo "Then: http://commgw.local/  and  ssh $(logname 2>/dev/null || echo user)@commgw.local"
    echo "If commgw.local does not resolve: look up the IP in your router (hostname commgw)." ;;
  off)
    nmcli connection delete "$CON" >/dev/null 2>&1 && echo "Profile '$CON' removed." || echo "No profile '$CON'."
    echo "After a reboot the Pi always starts as access point." ;;
  status)
    echo "Current mode: $(cat /run/commgw/mode 2>/dev/null || echo unknown)"
    s="$(nmcli -g 802-11-wireless.ssid connection show "$CON" 2>/dev/null || true)"
    [ -n "$s" ] && echo "Home profile: $s" || echo "Home profile: none" ;;
  *)
    die "usage: sudo bash pi/home-wifi.sh on|off|status" ;;
esac
