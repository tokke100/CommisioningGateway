# Commissioning Gateway

A Raspberry Pi 3 on a power bank for setting up EtherNet/IP devices. You connect **one device at a time, 1-to-1**, with a cable to `eth0`. The Pi broadcasts its own Wi-Fi access point (`wlan0`, no uplink) and you open the web UI on your smartphone. You give the device an IP address via BOOTP or DHCP and then switch BOOTP/DHCP off. Afterwards the cable goes back to the OT network. **The Pi is never connected to the OT network itself.**

- Node.js service without npm dependencies: BOOTP + DHCP (fixed binding), CIP ListIdentity, Get/Set on the TCP/IP Interface Object (0xF5) attr 3/5, helper address, temporary port forward to the device's web page.
- Mobile web UI in English or Dutch (English by default, switch under System → Language) with light/dark theme, history (CSV = commissioning list) and log.
- Also runs on a Windows laptop (test mode), with limitations (see below).

> **Use at your own risk.** Only use the gateway on a device that is disconnected from the production network. Check every IP change against your own IP list.

## Workflow per device

1. Unplug the device from the OT network and plug it into the Pi (or the laptop). Power up or restart the device.
2. **Device** screen: the MAC and protocol (BOOTP or DHCP) appear. Enter the IP and choose *Send*. A reservation or the first free address is suggested.
3. The Pi adds a **helper address** on eth0 in the device's subnet (highest free host, e.g. `.254`) and waits until the device answers ListIdentity.
4. *Disable BOOTP/DHCP*: the service first reads attr 3, then sets the method to static (0) and reads it back to verify.
5. Optional *Web page*: temporary TCP forward `wlan0:8080 → device:80` and `:8443 → :443`.
6. *Done* → *Next device*. The device moves to the **History** (CSV export).

Does the device already have an IP (e.g. a factory default)? Enter it under *Current IP*. The Pi adds a helper address in that subnet and searches for the device.

**Safety on CIP writes**:
- *Change IP* (attr 5) reads attr 5 first. If the decoded IP does not match the device's address, the service stops without writing anything.
- If the device reports a CIP error (e.g. *Attribute not settable*), it is shown in plain text in the log.
- If the service sees more than one MAC address or another BOOTP/DHCP server, assigning and port forwarding are blocked.

## Trying it without hardware

- **UI only**: open `web/index.html#demo` in a browser (via `file://` a mock API with a simulated device runs).
- **Service + simulated device**: `node tests/mock-device.js` starts an emulated EtherNet/IP device on `127.0.0.2:44819`. Use a config with `"eth"` = the loopback adapter, `"cipPort": 44819` and `"allowLoopback": true`, and enter `127.0.0.2` under *Current IP*.
- **Tests**: `node tests/run-tests.js`.

## Testing on a Windows laptop

1. Laptop cable straight to the device.
2. Double-click **`Start laptop.cmd`**: creates `service\config.json` from `config.laptop.example.json` (set `eth` to the name of your network adapter; the list is shown at start-up), starts the service and opens `http://127.0.0.1:8090/`.
3. Close other BOOTP/DHCP tools (e.g. the Rockwell BOOTP/DHCP tool or the EtherNet/IP Commissioning Tool): they use the same UDP port 67.
4. Power the device → a request appears → assign the IP.

Limitations of laptop mode:
- **Windows firewall**: if no request appears while the device is powered, the firewall is probably blocking incoming broadcasts. Use the Pi instead.
- **No helper address**: without admin rights Windows does not allow an extra IP. For CIP (BOOTP/DHCP off, change IP) and the web page, your network adapter must itself be in the device's subnet. Assigning via DHCP/BOOTP works without it.
- UDP 44818 may be taken by other software (e.g. FactoryTalk Linx). Not a problem: the service sends from a random port.

## Setting up the Pi

**Before you start**:
- **Raspberry Pi Imager** to write the SD card (requires admin rights on Windows).
- The Pi needs internet **once** for the installation: home Wi-Fi or a hotspot, never the OT network.

1. **SD card** (Raspberry Pi Imager): device *Raspberry Pi 3*, OS *Raspberry Pi OS Lite (64-bit)*. Under *OS customisation*:
   - hostname `commgw`
   - your own username and a strong password
   - Wi-Fi = your hotspot or home Wi-Fi (installation only), with your own country
   - your own time zone
   - SSH enabled
2. Boot the Pi and wait 2–3 min. Laptop on the same Wi-Fi: `ssh <user>@commgw.local`.
3. Copy the files (PowerShell, in this folder):
   ```powershell
   scp -r web service pi <user>@commgw.local:~/commgw/
   ```
   Is the folder in OneDrive (or another cloud folder)? Copy to a local folder first, see [Updating](#updating).
   *Alternative without a network between PC and Pi*: after flashing, put the SD card in the PC and copy to the `bootfs` partition (FAT, no admin needed; always **cancel** the "format disk" prompt for the other partition):
   ```powershell
   $d = (Get-Volume | Where-Object FileSystemLabel -eq 'bootfs').DriveLetter
   robocopy web "${d}:\commgw\web" /E; robocopy pi "${d}:\commgw\pi" /E; robocopy service "${d}:\commgw\service" /E /XF config.json /XD data
   ```
   Then on the Pi: `cp -r /boot/firmware/commgw ~/commgw`.
4. On the Pi:
   ```bash
   cd ~/commgw && sed -i 's/\r$//' pi/*.sh && sudo bash pi/install.sh
   ```
   The script asks for the SSID (default `COMGW`), the password (empty = generate a strong password, write it down) and the Wi-Fi country code (e.g. `BE`). Non-interactive: `sudo SSID=COMGW PSK=<password> COUNTRY=BE bash pi/install.sh`. Then `sudo reboot`. Your SSH session drops: from now on the Pi is an access point.
5. Phone → Wi-Fi **COMGW** → `http://10.42.0.1/`. Turn off mobile data, or choose "stay connected" when the phone reports there is no internet.
   SSH from the laptop: connect to the gateway's Wi-Fi and `ssh <user>@10.42.0.1`.
6. Only once everything works: `sudo bash ~/commgw/pi/overlay.sh on` and `sudo reboot` (read-only file system). From then on, updating requires `overlay.sh off` + reboot first.

What the script configures:

| Part | Setting |
|---|---|
| Access point | hostapd **WPA2-PSK/CCMP**. WPA3-SAE in AP mode is not reliable on the Pi 3. `ap_isolate`, max. 4 clients. |
| DHCP for the phone | dnsmasq on wlan0 only, without DNS and without gateway: the phone keeps mobile internet and only talks locally to the Pi. |
| eth0 | NetworkManager does not manage eth0 (no DHCP client towards the device). Base address `169.254.250.1/16`, helper addresses set by the service. |
| Routing | `ip_forward=0`, IPv6 off, nftables `forward` = drop. |
| Firewall | On wlan0 only 22/80/8080/8443 + DHCP. On eth0 only BOOTP/DHCP (67/68) and CIP replies. Avahi on wlan0 only. |
| Service | `commgw.service` as user `commgw`, only `CAP_NET_BIND_SERVICE` + `CAP_NET_ADMIN`, `ProtectSystem=strict`. |
| Clock | The Pi has no real-time clock and boots at the last shutdown time. The phone syncs the service time when the UI is opened (`/api/time`). Log lines from before that moment are corrected; if the clock was never synced, they get `≈` in the UI and `not synchronised` in the CSV clock column. |

View the log: `journalctl -u commgw -f`.

### Development mode on home Wi-Fi

Laptop and phone then don't need to join COMGW: the Pi connects to your home Wi-Fi (`http://commgw.local/`, `ssh <user>@commgw.local`).
- Enable: `sudo bash pi/home-wifi.sh on` (asks for SSID + password, creates the NetworkManager profile `commgw-home`), then `sudo reboot`. Disable: `home-wifi.sh off`. Status: `home-wifi.sh status`.
- Decision at every boot (`pi/commgw-net-up.sh`): home profile exists **and** no cable in eth0 **and** the home SSID is visible → home mode; otherwise, or if connecting fails → access point. Switching = reboot.
- **IT/OT boundary**: in home mode eth0 is down, hostapd and dnsmasq do not start, and the service refuses every action on eth0 (BOOTP/DHCP, CIP, helper address, port forward). The UI shows a yellow banner. Configuring a device is therefore only possible in AP mode.
- In home mode the web UI is open to the whole home network (no login).

### Full test with a PC acting as the device

Full chain without a real device: Pi in AP mode, network cable PC ↔ Pi eth0, the PC emulates a device with `tests/mock-device.js` (ListIdentity, attr 3/5, MAC via 0xF6). The PC must allow inbound UDP/TCP 44819. If software on the PC occupies 44818 (e.g. FactoryTalk Linx), use test port 44819 as below; otherwise the real port 44818 works and steps 1 and 8 are not needed. While the test port is active, the UI shows a red banner.

1. Pi (on home Wi-Fi): `ssh -t <user>@commgw.local "sudo sed -i 's/\"platform\": \"pi\",/\"platform\": \"pi\", \"cipPort\": 44819,/' /etc/commgw/config.json"`
2. PC: VPN off, network adapter towards the Pi on DHCP. Note the MAC: `Get-NetAdapter | Select-Object Name, MacAddress`. Cable PC ↔ Pi, restart the Pi → it starts as **COMGW**. Phone on COMGW.
3. UI → System: range in a **different subnet from your home network**, e.g. `10.77.0.10`–`10.77.0.99`, mask `255.255.255.0`, no gateway.
4. Device: DHCPDISCOVER from the PC's MAC → assign `10.77.0.10`, name `TEST-PC`. The PC gets the address (`ipconfig`; if not: unplug/replug the cable).
5. The Pi searches 10.77.0.10 for 2 min. Start the mock device after ±20 s: `node tests/mock-device.js 10.77.0.10 --port 44819 --mac <PC-MAC>` → recognised.
6. DHCP off (attr 3) → mock output/log: 0x02 → 0x00. (Not attr 5: the mock only changes its own value, the PC keeps its IP.)
7. Search again + name by MAC: stop the mock (Ctrl+C), unplug/replug, *Search* on 10.77.0.10 → "retrying up to 60 s"; restart the mock within 60 s → recognised with name `TEST-PC` from the history.
8. **Revert afterwards**: `ssh -t <user>@commgw.local "sudo sed -i 's/ \"cipPort\": 44819,//' /etc/commgw/config.json && sudo systemctl restart commgw"` → red banner gone.

### SSH key (one-off)

So ssh/scp no longer ask for a password (only `sudo` does):
```powershell
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\id_ed25519_commgw" -N '""' -C commgw
Get-Content "$env:USERPROFILE\.ssh\id_ed25519_commgw.pub" | ssh <user>@commgw.local "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
Add-Content "$env:USERPROFILE\.ssh\config" "`nHost commgw.local 10.42.0.1`n  User <user>`n  IdentityFile ~/.ssh/id_ed25519_commgw`n  IdentitiesOnly yes`n" -Encoding ascii
```
`commgw.local` works in both modes (mDNS on wlan0).

### Updating

**With the script** (from this folder; overlay off): `powershell -ExecutionPolicy Bypass -File pi\update.ps1 [-User <user>] [-Target <host>] [-Parts web,service,pi]` (user defaults to `$env:COMMGW_USER`, otherwise `pi`; host defaults to `commgw.local`). It first copies to `%TEMP%`, compares every file size on the Pi with the local one, and only installs if everything matches (one sudo password). With `pi`, the boot script is updated as well (effective after a reboot).

**Manually** (overlay off), laptop on the gateway's Wi-Fi. Two pitfalls:
- Files in OneDrive (and other cloud folders) are reparse points: Windows `scp` copies them as **0 bytes** (the service then starts empty and restarts endlessly). Copy to a local folder first and check the sizes.
- `scp` carries over the Windows read-only attribute (`dr-xr-xr-x`): run `chmod -R u+w` first, otherwise `rm` fails.

```powershell
$tmp = "$env:TEMP\commgw-upd"; Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
robocopy web "$tmp\web" /E /NFL /NDL /NJH /NJS; robocopy service "$tmp\service" /E /XF config.json /XD data /NFL /NDL /NJH /NJS; robocopy pi "$tmp\pi" /E /NFL /NDL /NJH /NJS
ssh <user>@10.42.0.1 "chmod -R u+w ~/commgw; rm -rf ~/commgw/web ~/commgw/service ~/commgw/pi"
scp -r "$tmp\web" "$tmp\service" "$tmp\pi" <user>@10.42.0.1:~/commgw/
ssh <user>@10.42.0.1 "wc -c ~/commgw/service/server.js"   # must equal the local size, not 0
ssh -t <user>@10.42.0.1 "sudo rm -rf /opt/commgw/web /opt/commgw/service && sudo cp -r ~/commgw/web ~/commgw/service /opt/commgw/ && sudo chown -R root:root /opt/commgw && sudo chmod -R a+rX,go-w /opt/commgw && sudo systemctl restart commgw && sleep 5 && systemctl status commgw --no-pager | head -5"
```

## Structure

```
web/                 UI, served by the service
  index.html         screens via hash: #demo (or empty) = Device, #hist = History, #log = Log, #sys = System
  js/gw-core.js      validation, helper address, Configuration Control (browser + Node)
  js/api.js          real API (fetch + Server-Sent Events); mock-api.js only via file:// or ?mock
  js/mock-api.js     mock API with the same contract as the service (#demo: a device in DHCP mode on the cable)
service/
  server.js          HTTP + API + SSE, only on cfg.http.host (never 0.0.0.0); POST requires header X-Gw
  lib/dhcp.js        BOOTP/DHCP parse/build + decision (OFFER/ACK/NAK)
  lib/cip.js         encapsulation, ListIdentity, SendRRData, attr 5 encoding, status texts
  lib/gateway.js     state machine (same contract as the mock)
  lib/netif.js       link, helper address (ip addr), Wi-Fi clients (iw), ip_forward/overlay
  lib/proxy.js       TCP port forward
  config.*.example.json
pi/install.sh, pi/overlay.sh, pi/home-wifi.sh (+ pi/commgw-net-up.sh: network choice at boot)
tests/run-tests.js   node tests/run-tests.js (core + service, also against tests/mock-device.js)
```

`service/config.json` and `service/data/` are local and listed in `.gitignore`.

## Devices and open points

- **Target devices**: I/O adapters and other EtherNet/IP devices, generic per CIP Vol 2 (TCP/IP Interface Object 0xF5).
- **Tested**: Endress+Hauser Promass 500 (EtherNet/IP), ListIdentity "Promass300/500EI", vendor 1182. Factory default DHCP; IP via DHCP binding, disabling attr 3 and attr 5 (change IP, same subnet) work. Changing to a different subnet via attr 5 not yet tested.
- **Attr 5 encoding** (UDINT little-endian): the safety stop protects against a wrong byte order on a device that encodes differently.
- **Duplicate IPs on the OT network** are not detected by the Pi. Use your IP list as reservations (System → Reservations, `MAC;IP;name`).
- **Overlay**: history and log are then kept in RAM and are lost after a reboot. Export the CSV from the phone.
- **Synthetic test data**: MACs `02:1A:…`, IPs 192.168.x / 127.0.0.x.

## License

Copyright (C) 2026 The Commissioning Gateway contributors.

Free software under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`), see [LICENSE](LICENSE). You may use, modify and distribute it. If you distribute a (modified) version, you must also provide the source code under the same license. Improvements are welcome back in the project. The software comes without any warranty.
