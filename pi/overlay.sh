#!/usr/bin/env bash
# Read-only overlay filesystem on/off (raspi-config). Reboot after every change.
#   sudo bash pi/overlay.sh on       → root (and boot) read-only; changes only live in RAM
#   sudo bash pi/overlay.sh off      → writable again (needed for updates or another configuration)
#   sudo bash pi/overlay.sh status
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
command -v raspi-config >/dev/null || { echo "raspi-config not found"; exit 1; }
case "${1:-status}" in
  on)
    raspi-config nonint do_overlayfs 0
    raspi-config nonint do_boot_ro 0 2>/dev/null || true
    echo "Overlay on after reboot: sudo reboot. History/log are then lost on power-off: export the CSV from the phone." ;;
  off)
    raspi-config nonint do_overlayfs 1
    echo "Overlay off after reboot: sudo reboot (with a read-only boot partition: first 'sudo mount -o remount,rw /boot/firmware')." ;;
  status)
    if grep -q ' / overlay ' /proc/mounts; then echo "Overlay: ON (root is read-only)"; else echo "Overlay: OFF"; fi ;;
  *) echo "usage: $0 on|off|status"; exit 1 ;;
esac
