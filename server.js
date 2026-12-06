import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import { bootstrap } from "@mercuryworkshop/proxy-bootstrap";

const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT) || 3030;

// Scramjet's service worker, client bundles and the Wisp endpoint (/wisp/)
const { routeRequest, routeUpgrade } = await bootstrap();

const app = express();
app.use((req, res, next) => {
  if (routeRequest(req, res)) return;
  next();
});
app.use(express.static(join(here, "public")));

const server = http.createServer(app);
server.on("upgrade", (req, socket, head) => {
  if (routeUpgrade(req, socket, head)) return;
  socket.destroy();
});
server.listen(port, () => console.log(`Potassium is running on http://localhost:${port}`));
