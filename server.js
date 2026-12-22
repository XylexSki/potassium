import http from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import { createRequire } from "node:module";
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";
import { createBloxHandler } from "./blox.js";
import { handleGp } from "./gp.js";
import { handleMx } from "./mx.js";
import { handleBloxApi } from "./bloxapi.js";
import { createRelay, handleRelayStatus } from "./bloxrelay.js";
import { createRelayVia, handleRelayViaStatus } from "./relayvia.js";
import { createChat } from "./chat.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3030;

// The site normally lives in ./public/index.html. If it was uploaded next to this file instead, use that.
const publicDir = join(here, "public");
const indexFile = [join(publicDir, "index.html"), join(here, "index.html")].find(existsSync);
if (indexFile) console.log("Serving the site from " + indexFile);
else console.error("index.html not found. Put it at public/index.html next to server.js.");

// Scramjet's service worker, client bundles and the Wisp endpoint (/wisp/).
// proxy-bootstrap downloads the newest Scramjet from npm on every start, alphas included,
// and ignores its own version pins. Scramjet 3.0.0-alpha.1 blanks every proxied page
// (Browser tab, Lumin through the server), so hide every version but the ones this site
// is built for while it looks. To upgrade, change PIN, test, then deploy.
const PIN = { "@mercuryworkshop/scramjet-controller": "0.1.0", "@mercuryworkshop/scramjet-utils": "0.1.0" };
const REGISTRY = "https://registry.npmjs.org/";
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  const name = String(url).startsWith(REGISTRY) ? decodeURIComponent(String(url).slice(REGISTRY.length)) : "";
  if (!res.ok || !name.startsWith("@mercuryworkshop/") || name.split("/").length !== 2) return res;
  const doc = await res.json();
  const keep = (v) => (PIN[name] ? v === PIN[name] : !v.includes("-"));
  doc.versions = Object.fromEntries(Object.entries(doc.versions || {}).filter(([v]) => keep(v)));
  return new Response(JSON.stringify(doc), { status: res.status, headers: { "content-type": "application/json" } });
};
let routeRequest, routeUpgrade;
try {
  ({ routeRequest, routeUpgrade } = await bootstrap());
} finally {
  globalThis.fetch = realFetch;
}

// Roblox (webblox): /blox/ serves Roblox's browser client. Its engine is downloaded
// with `npm run fetch:webblox` into vendor/webblox/engine/. It talks to Roblox
// through this server's Wisp endpoint (/wisp/).
const require = createRequire(import.meta.url);
const handleBlox = createBloxHandler({
  host: join(here, "webblox"),
  engine: join(here, "vendor", "webblox", "engine"),
  epoxy: join(dirname(require.resolve("@mercuryworkshop/epoxy-transport")), "index.mjs"),
});
if (!existsSync(join(here, "vendor", "webblox", "engine", "WasmPlayer.js"))) {
  console.log("Roblox engine not downloaded yet. Run: npm run fetch:webblox");
}

// Chat tab: a WebSocket at /chat, and the profile pictures.
const chat = createChat();

const app = express();
app.use(handleBlox);
app.use(handleGp);
app.use(handleMx);
app.use(handleBloxApi);
app.use(handleRelayStatus);
app.use(handleRelayViaStatus);
app.use(chat.handlePicture);
app.use((req, res, next) => {
  if (routeRequest(req, res)) return;
  next();
});
if (existsSync(publicDir)) app.use(express.static(publicDir));
app.get("/", (req, res) => {
  if (indexFile) return res.sendFile(indexFile);
  res.status(500).type("text").send("index.html is missing. Put it at public/index.html in your repo (next to server.js) and redeploy.");
});

const server = http.createServer(app);
// Roblox gameplay relay (WebSocket at /blox-relay): the Roblox page tries it before a direct connection.
const handleRelayUpgrade = createRelay();
// Settings > Roblox > Relay server, carried through this server (/relay-via/<host>/…).
const handleRelayViaUpgrade = createRelayVia();
server.on("upgrade", (req, socket, head) => {
  if (handleRelayUpgrade(req, socket, head)) return;
  if (handleRelayViaUpgrade(req, socket, head)) return;
  if (chat.handleUpgrade(req, socket, head)) return;
  if (routeUpgrade(req, socket, head)) return;
  socket.destroy();
});
server.listen(port, () => console.log(`Potassium is running on http://localhost:${port}`));
