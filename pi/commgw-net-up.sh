#!/bin/sh
# Commissioning Gateway: choose the network mode at boot and prepare the interfaces
# (before hostapd, dnsmasq and the service). Installed as /usr/local/sbin/commgw-net-up by pi/home-wifi.sh.
#
#   ap   = field: wlan0 = access point 10.42.0.1/24 without uplink, eth0 for the service
#   home = development mode: wlan0 = client on the home Wi-Fi (NetworkManager profile commgw-home), eth0 OFF
#
# Home only if ALL conditions hold: the profile exists, there is no cable in eth0
# and the home SSID is visible. Otherwise, or if connecting fails: AP mode.
# IT/OT boundary: in home mode eth0 stays down and the service refuses every action on eth0.
#
# NetworkManager: which interfaces NM does NOT manage is set in /etc/NetworkManager/conf.d/90-commgw.conf.
# This script rewrites that file at every boot according to the mode (eth0 always, wlan0 only in AP mode)
# and restarts NM only when the content changes. Tested: a conf in /run, "nmcli general reload conf"
# and "nmcli device set wlan0 managed yes" do NOT work (the conf in /etc wins, wlan0 stayed unmanaged).

AP_IP=10.42.0.1
CON=commgw-home
RUN=/run/commgw
NMCONF=/etc/NetworkManager/conf.d/90-commgw.conf

# $1 = list for unmanaged-devices; restarts NM when the content changes
nm_unmanaged() {
  [ -d /etc/NetworkManager ] || return 0
  want="$(printf '# Commissioning Gateway (written by commgw-net-up at every boot)\n[keyfile]\nunmanaged-devices=%s\n' "$1")"
  if [ "$(cat "$NMCONF" 2>/dev/null)" != "$want" ]; then
    mkdir -p /etc/NetworkManager/conf.d
    printf '%s\n' "$want" > "$NMCONF"
    echo "commgw: NM unmanaged-devices=$1, restarting NetworkManager"
    systemctl restart NetworkManager 2>/dev/null || true
    sleep 2
  fi
}

mkdir -p "$RUN"
rm -f "$RUN/ap" "$RUN/mode"
rfkill unblock wlan 2>/dev/null || true
sysctl -q -w net.ipv4.ip_forward=0
# default (field): NM leaves wlan0 and eth0 alone, also if the previous boot was at home
nm_unmanaged "interface-name:wlan0;interface-name:eth0"
ip link set dev wlan0 up

mode=ap
if command -v nmcli >/dev/null 2>&1; then
  names="$(nmcli -t -f NAME connection show 2>/dev/null)"
  if printf '%s\n' "$names" | grep -qxF "$CON"; then
    ssid="$(nmcli -g 802-11-wireless.ssid connection show "$CON" 2>/dev/null)"
    ip link set dev eth0 up
    sleep 3
    if [ "$(cat /sys/class/net/eth0/carrier 2>/dev/null || echo 0)" = 1 ]; then
      echo "commgw: cable in eth0 -> AP mode"
    elif [ -n "$ssid" ]; then
      for i in 1 2 3; do
        if iw dev wlan0 scan 2>/dev/null | sed -n 's/^[[:space:]]*SSID: //p' | grep -qxF "$ssid"; then mode=home; break; fi
        sleep 2
      done
      [ "$mode" = home ] || echo "commgw: home Wi-Fi '$ssid' not seen -> AP mode"
    fi
  fi
fi

if [ "$mode" = home ]; then
  ip link set dev eth0 down
  ip addr flush dev wlan0
  nm_unmanaged "interface-name:eth0"
  st=""
  for i in $(seq 1 30); do
    st="$(nmcli -t -f DEVICE,STATE device 2>/dev/null | sed -n 's/^wlan0://p')"
    case "$st" in ''|unmanaged*|unavailable*) sleep 1 ;; *) break ;; esac
  done
  echo "commgw: wlan0 in NetworkManager: ${st:-not found}"
  if nmcli --wait 40 connection up "$CON"; then
    echo home > "$RUN/mode"
    echo "commgw: development mode on home Wi-Fi '$ssid', eth0 off"
    exit 0
  fi
  echo "commgw: connecting to '$ssid' failed -> AP mode"
  nmcli connection down "$CON" >/dev/null 2>&1 || true
  nm_unmanaged "interface-name:wlan0;interface-name:eth0"
  ip link set dev wlan0 up
  ip addr flush dev wlan0
fi

ip addr replace "$AP_IP/24" dev wlan0
ip link set dev eth0 up
touch "$RUN/ap"
echo ap > "$RUN/mode"
echo "commgw: AP mode"
