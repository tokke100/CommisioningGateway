# Commissioning Gateway - update the Pi from a Windows laptop (Windows PowerShell 5.1).
#   powershell -ExecutionPolicy Bypass -File pi\update.ps1                   # web + service
#   powershell -ExecutionPolicy Bypass -File pi\update.ps1 -Parts web        # web only
#   powershell -ExecutionPolicy Bypass -File pi\update.ps1 -Parts web,service,pi -User myuser -Target 10.42.0.1
# Works in AP and home mode (commgw.local). With an SSH key (README "SSH key") only the sudo password is asked.
#
# Why this way: scp straight from OneDrive copies files as 0 bytes (reparse points) and carries over the
# Windows read-only attribute. So first robocopy to %TEMP%, then scp, and compare the sizes on the Pi
# with the local ones before anything goes into /opt.
param(
  [string]$Target = 'commgw.local',
  [string]$User = $(if ($env:COMMGW_USER) { $env:COMMGW_USER } else { 'pi' }),   # or environment variable COMMGW_USER
  [string]$Parts = 'web,service'   # comma list (powershell -File does not pass arrays)
)
$ErrorActionPreference = 'Stop'
$Parts = @($Parts -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
foreach ($d in $Parts) { if ('web', 'service', 'pi' -notcontains $d) { throw "Unknown part '$d' (web, service, pi)" } }
$src = Split-Path -Parent $PSScriptRoot
$tmp = Join-Path $env:TEMP 'commgw-upd'
$ssh = "$User@$Target"
# do not hang forever when the Wi-Fi drops (Windows often switches away from a Wi-Fi without internet)
$opt = @('-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3')

Write-Host "== 1. Local copy ($tmp)"
foreach ($d in $Parts) {
  $t = Join-Path $tmp $d
  if (Test-Path $t) { Remove-Item $t -Recurse -Force }
  if ($d -eq 'service') { robocopy (Join-Path $src $d) $t /E /XF config.json /XD data /NFL /NDL /NJH /NJS | Out-Null }
  else { robocopy (Join-Path $src $d) $t /E /NFL /NDL /NJH /NJS | Out-Null }
}
# expected sizes (relative path -> bytes), and no empty files in the copy
$expected = @{}
foreach ($d in $Parts) {
  Get-ChildItem (Join-Path $tmp $d) -Recurse -File | ForEach-Object {
    # not via $tmp.Length: %TEMP% can be an 8.3 path (e.g. JOHNDO~1) while FullName gives the long path
    $m = '\commgw-upd\'
    $rel = $_.FullName.Substring($_.FullName.IndexOf($m) + $m.Length).Replace('\', '/')
    $expected[$rel] = $_.Length
  }
}
$empty = $expected.GetEnumerator() | Where-Object { $_.Value -eq 0 }
if ($empty) { throw "Empty files in the copy: $($empty.Name -join ', ')" }
Write-Host "   $($expected.Count) files"

Write-Host "== 2. To ~/commgw on $Target"
$list = ($Parts | ForEach-Object { "~/commgw/$_" }) -join ' '
ssh @opt $ssh "mkdir -p ~/commgw && chmod -R u+w ~/commgw && rm -rf $list"
if ($LASTEXITCODE) { throw "ssh failed ($LASTEXITCODE)" }
scp @opt -r ($Parts | ForEach-Object { Join-Path $tmp $_ }) "${ssh}:~/commgw/"
if ($LASTEXITCODE) { throw "scp failed ($LASTEXITCODE)" }

Write-Host "== 3. Checking sizes"
$dirs = ($Parts | ForEach-Object { $_ }) -join ' '
$remote = ssh @opt $ssh "cd ~/commgw && find $dirs -type f -printf '%p %s\n'"
$errors = @()
$seen = @{}
foreach ($r in $remote) {
  $i = $r.LastIndexOf(' ')
  $p = $r.Substring(0, $i); $n = [long]$r.Substring($i + 1); $seen[$p] = $true
  if ($expected.ContainsKey($p) -and $expected[$p] -ne $n) { $errors += "$p : Pi $n, local $($expected[$p])" }
}
foreach ($k in $expected.Keys) { if (-not $seen.ContainsKey($k)) { $errors += "$k : missing on the Pi" } }
if ($errors.Count) { $errors | ForEach-Object { Write-Host "   ERROR $_" -ForegroundColor Red }; throw 'Copy does not match: nothing installed' }
Write-Host "   all $($expected.Count) files correct"

Write-Host "== 4. Installing in /opt/commgw and restarting the service (sudo password)"
$cmd = @()
foreach ($d in $Parts | Where-Object { $_ -ne 'pi' }) { $cmd += "sudo rm -rf /opt/commgw/$d && sudo cp -r ~/commgw/$d /opt/commgw/" }
$cmd += 'sudo chown -R root:root /opt/commgw && sudo chmod -R a+rX,go-w /opt/commgw'
if ($Parts -contains 'pi') { $cmd += "sed -i 's/\r`$//' ~/commgw/pi/*.sh && sudo bash ~/commgw/pi/home-wifi.sh base && echo 'pi/: boot script updated, effective after a reboot'" }
$cmd += 'sudo systemctl restart commgw && sleep 6 && echo "commgw: $(systemctl is-active commgw)" && journalctl -u commgw -n 6 --no-pager -o cat'
ssh @opt -t $ssh ($cmd -join ' && ')
if ($LASTEXITCODE) { throw "installation failed ($LASTEXITCODE)" }
Write-Host '== Done' -ForegroundColor Green
