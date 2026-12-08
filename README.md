# Potassium

The Potassium site plus the small server its **Browser** tab needs (Scramjet proxy).

## Run it
1. Install Node.js 18 or newer.
2. In this folder run:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3030

The first start downloads Scramjet's files from npm, so it needs internet. Set `PORT` to change the port.

## Putting it online
Host this folder on any Node host (Render, Railway, Fly.io, a VPS). It must be served over **https** (localhost is fine for testing),
and the host must allow WebSockets, because the proxy talks to a `/wisp/` WebSocket.
Static hosts such as GitHub Pages can't run the proxy: the Browser tab will show a notice there, but Games and the rest still work.

## Lumin on blocked networks
If Lumin's servers are blocked, the Games tab automatically loads Lumin through this server instead
(Settings > Lumin connection controls this). That only works when the site is running on this server,
not on a static host or opened as a file.

## Roblox tab
The Roblox tab runs Roblox's own browser client (from https://github.com/x8rr/webblox-built) at `/blox/`.
Its engine (about 270 MB, Roblox's files) isn't included. Download it once:

```
npm run fetch:webblox
```

On Render, set the **Build command** to `npm run build` (installs packages and downloads the engine).
Roblox opens in its own tab and talks to Roblox through this server's Wisp endpoint (`/wisp/`).
Game traffic itself goes straight from the browser to Roblox's game servers, not through this server.

## Files
- `public/index.html`: the Potassium site
- `server.js`: serves the site and Scramjet (service worker, controller, libcurl transport, Wisp)
- `blox.js`, `webblox/`, `scripts/fetch-webblox.mjs`: the Roblox tab (from webblox-built, adapted)
