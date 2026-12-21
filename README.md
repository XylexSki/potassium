# Potassium

https://frchurch.org
https://potassium-86vb.onrender.com

## Roblox backend

`/blox/` runs Roblox's own browser client. Its backend is built from [ytsodacan/webblox](https://github.com/ytsodacan/webblox) and [x8rr/webblox-built](https://github.com/x8rr/webblox-built):

- `webblox/backend.js` (page): Roblox requests and WebSockets over Wisp, the cookie jar, the session. `webblox/roblox.js` holds the rules it follows (who the client says it is, how joins are asked for and answered).
- `webblox/relay.js` (engine threads): the game connection, through a relay first, then straight to Roblox.
- `blox.js` (server): the page's files and the engine. `bloxrelay.js`: the other end of the game connection. `bloxcheck.js`: what `/blox-relay/status` reports about this server's network.

`node --test *.test.mjs` runs the tests (the relay test needs `openssl`).

The relay opens the game connection with [quico](https://github.com/colocohen/quico), which sends Roblox what a browser would: the game server's own name and the page's origin. The library before it always named the server `localhost` and sent no origin, and Roblox accepted its connections but refused the game session. `package.json` pins quico's version, because `bloxrelay.js` reads two of its private fields to say why a connection failed.

## Roblox relay server

Roblox sign-in, joining and gameplay go through the server of the site you're on. Roblox's game servers don't answer some hosts: on Render, every game tried so far stopped with error 279, from three Roblox data centres and joined both ways. So Settings > Roblox > Relay server can send all three through another server instead. Leave it empty to use the site's own server, which is what you want once Potassium runs somewhere Roblox answers (a domain you own pointing at a computer at home, say).

**A computer at home.** Install [Node.js](https://nodejs.org) 20 or newer, download this repository, and in its folder run:

```bash
npm install
```

```bash
npm run home
```

On Windows you can double-click `home-relay.cmd` in the folder instead: it installs on the first run and starts the relay. It prints an https address. Paste it into Settings > Roblox > Relay server, press Test, then Save. When the network you play on blocks that address (school filters block the free tunnel domains), Test and Save find that out and send the traffic through the Potassium site's server instead (`/relay-via/<host>/`): the filter only sees Potassium, and Roblox still sees your home connection. Keep the window open and the computer awake while you play. The home relay only reaches Roblox (its Wisp server allows Roblox's sites on port 443, and its relay only Roblox's game servers), but anyone with the address can send Roblox traffic through your connection, so keep it to yourself.

It uses [cloudflared](https://github.com/cloudflare/cloudflared) for the address when that's installed, and otherwise ssh to localhost.run (ssh comes with Windows 10 and later, macOS and Linux). Free addresses change every time it starts. If a network blocks one, try another with `TUNNEL=localhost.run` or `TUNNEL=pinggy` (pinggy's free sessions end after an hour); in Windows PowerShell, `$env:TUNNEL="pinggy"; npm run home`.

**A domain you own.** A filter has no list to block your own domain on. Run `TUNNEL=none npm run home` (it listens on port 8787, or `PORT`) and point an https address at it, for example a [named Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/get-started/create-local-tunnel/) for `relay.yourdomain.com` with the service `http://localhost:8787`. Put `https://relay.yourdomain.com` in Settings.

**Another Potassium site** works as a relay server too: give its address. Every Potassium server's `/blox-relay` accepts other sites, since it only reaches Roblox's game servers.
