@echo off
rem Commissioning Gateway on a laptop (test mode): service on http://127.0.0.1:8090/
cd /d "%~dp0"
if not exist "service\config.json" (
  copy "service\config.laptop.example.json" "service\config.json" >nul
  echo service\config.json created. Check that "eth" = the name of the network adapter to the device.
)
echo Network adapters with IPv4:
node -e "const o=require('os').networkInterfaces();for(const n in o){const a=o[n].filter(x=>x.family==='IPv4'||x.family===4);if(a.length)console.log('  '+n+': '+a.map(x=>x.address).join(', '))}"
echo.
start "" "http://127.0.0.1:8090/"
node service\server.js --config service\config.json
pause
