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

## Files
- `public/index.html`: the Potassium site
- `server.js`: serves the site and Scramjet (service worker, controller, libcurl transport, Wisp)
