# Potassium

https://frchurch.org
https://potassium-86vb.onrender.com

## Roblox relay on another computer

If games stop with error 279 and the relay line says the game server "didn't answer this server", Roblox isn't answering Potassium's host. Run Potassium on a computer whose network reaches Roblox (a home computer, say) and relay through that instead. On that computer, with [Node.js](https://nodejs.org) installed:

```bash
npm install
BLOX_RELAY_ORIGINS=https://potassium-86vb.onrender.com PORT=8080 node server.js
```

(In Windows PowerShell: `$env:BLOX_RELAY_ORIGINS="https://potassium-86vb.onrender.com"; $env:PORT="8080"; node server.js`.)

Give it an https address, for example with a Cloudflare Tunnel ([cloudflared](https://github.com/cloudflare/cloudflared)): `cloudflared tunnel --url http://localhost:8080` (a quick tunnel's address changes each time it starts). Put that address in Settings > Roblox > Relay server and press Test. The computer has to stay on while you play.
