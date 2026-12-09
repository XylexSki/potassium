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
import { createRelay, handleRelayStatus } from "./bloxrelay.js";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3030;

// The site normally lives in ./public/index.html. If it was uploaded next to this file instead, use that.
const publicDir = join(here, "public");
const indexFile = [join(publicDir, "index.html"), join(here, "index.html")].find(existsSync);
if (indexFile) console.log("Serving the site from " + indexFile);
else console.error("index.html not found. Put it at public/index.html next to server.js.");

// Scramjet's service worker, client bundles and the Wisp endpoint (/wisp/)
const { routeRequest, routeUpgrade } = await bootstrap();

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

const app = express();
app.use(handleBlox);
app.use(handleGp);
app.use(handleMx);
app.use(handleRelayStatus);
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
// Roblox gameplay relay (WebSocket at /blox-relay), used only when that setting is on.
const handleRelayUpgrade = createRelay();
server.on("upgrade", (req, socket, head) => {
  if (handleRelayUpgrade(req, socket, head)) return;
  if (routeUpgrade(req, socket, head)) return;
  socket.destroy();
});
server.listen(port, () => console.log(`Potassium is running on http://localhost:${port}`));
