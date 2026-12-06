import http from "node:http";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3030;

// The site normally lives in ./public/index.html. If it was uploaded next to this file instead, use that.
const publicDir = join(here, "public");
const indexFile = [join(publicDir, "index.html"), join(here, "index.html")].find(existsSync);
if (indexFile) console.log("Serving the site from " + indexFile);
else console.error("index.html not found. Put it at public/index.html next to server.js.");

// Scramjet's service worker, client bundles and the Wisp endpoint (/wisp/)
const { routeRequest, routeUpgrade } = await bootstrap();

const app = express();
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
server.on("upgrade", (req, socket, head) => {
  if (routeUpgrade(req, socket, head)) return;
  socket.destroy();
});
server.listen(port, () => console.log(`Potassium is running on http://localhost:${port}`));
