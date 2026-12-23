// Potassium home relay: run this on a computer at home (npm run home) so Roblox sees a home
// connection instead of a data centre, whose addresses Roblox's game servers can ignore.
// It serves only what the Roblox page and the Music tab need: Wisp (/wisp/), limited to
// Roblox's sites and YouTube's player, and the gameplay relay (/blox-relay). Join and gameplay
// then both leave from this computer, and YouTube, which turns away data centres too, sees a
// home connection. It opens a free https tunnel and prints the address to paste into
// Potassium → Settings → Roblox → Relay server, on any Potassium site.
//
// PORT (default 8787) is the local port. TUNNEL picks the tunnel: cloudflared (used when
// installed), localhost.run (needs only ssh, built into Windows 10+, macOS and Linux), pinggy
// (sessions end after 60 minutes) or none (your own address, such as a domain you own).
import http from "node:http";
import { spawn } from "node:child_process";
import express from "express";
import { server as wisp, logging } from "@mercuryworkshop/wisp-js/server";
import { createRelay, handleRelayStatus, loadLibrary } from "./bloxrelay.js";

const PORT = Number(process.env.PORT) || 8787;
// Behind a tunnel only this computer needs to reach it (no firewall prompt, nothing open on the
// home network). TUNNEL=none listens everywhere, for a route you set up yourself.
const LOCAL = "127.0.0.1";
const HOST = process.env.TUNNEL === "none" ? undefined : LOCAL;
// Roblox's sites, YouTube's player and its video servers, on 443 only, so the tunnel address can't be used to reach anything else
// through this connection.
Object.assign(wisp.options, {
  hostname_whitelist: [/(^|\.)roblox\.com$/i, /(^|\.)rbxcdn\.com$/i, /^www\.youtube\.com$/i, /(^|\.)googlevideo\.com$/i],
  port_whitelist: [443],
  allow_udp_streams: false,
  allow_direct_ip: false,
  // The gameplay relay connects over IPv4 (bloxrelay.js), so the join does too: Roblox may
  // only let a game connection in from the address that asked to join.
  dns_result_order: "ipv4first",
});
logging.set_level(logging.WARN);

const app = express();
app.use(handleRelayStatus);
app.get("/", (req, res) => res.type("text").send("Potassium home relay is running. Paste this address into Potassium → Settings → Roblox → Relay server."));

const server = http.createServer(app);
const relay = createRelay();
server.on("upgrade", (req, socket, head) => {
  if (relay(req, socket, head)) return;
  if ((req.url || "").split("?")[0] === "/wisp/") return wisp.routeRequest(req, socket, head);
  socket.destroy();
});

const TUNNELS = {
  cloudflared: {
    command: "cloudflared",
    args: ["tunnel", "--no-autoupdate", "--url", `http://${LOCAL}:${PORT}`],
    address: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/,
  },
  "localhost.run": {
    command: "ssh",
    args: ["-T", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30", "-R", `80:${LOCAL}:${PORT}`, "nokey@localhost.run"],
    address: /https:\/\/[a-z0-9-]+\.lhr\.life/,
  },
  pinggy: {
    command: "ssh",
    args: ["-T", "-p", "443", "-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30", "-R", `0:${LOCAL}:${PORT}`, "a.pinggy.io"],
    address: /https:\/\/[a-z0-9.-]+\.pinggy\.link/,
  },
};

function announce(address) {
  console.log(`
Home relay address:

  ${address}

Paste it into Potassium → Settings → Roblox → Relay server, then press Test.
Keep this window open (and the computer awake) while you play or listen; Ctrl+C stops it.
Anyone with the address can send Roblox and YouTube traffic through your home connection, so keep it to yourself.
`);
}

let tunnel = null;
function startTunnel(name, chosen) {
  const { command, args, address } = TUNNELS[name];
  let failed = false;
  let shown = false;
  tunnel = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] }); // stdin stays open: ssh ends the tunnel on EOF
  const read = (chunk) => {
    const found = address.exec(String(chunk));
    if (found && !shown) {
      shown = true;
      announce(found[0]);
    }
  };
  tunnel.stdout.on("data", read);
  tunnel.stderr.on("data", read);
  tunnel.on("error", (error) => {
    failed = true;
    if (error.code === "ENOENT" && name === "cloudflared" && !chosen) return startTunnel("localhost.run", false);
    console.error(`Couldn't start the ${name} tunnel (${command}: ${error.message}). Set TUNNEL to another one, or TUNNEL=none and give http://localhost:${PORT} an https address yourself.`);
  });
  tunnel.on("exit", () => {
    if (failed) return;
    console.log(shown
      ? `The ${name} tunnel closed. Opening a new one in 5 s; its address will be different, so paste it into Settings again.`
      : `The ${name} tunnel didn't open (this network may block it). Trying again in 5 s; Ctrl+C and set TUNNEL to try another.`);
    setTimeout(() => startTunnel(name, chosen), 5000);
  });
}

server.listen(PORT, HOST, async () => {
  console.log(`Potassium home relay on http://${HOST ?? "localhost"}:${PORT}`);
  try {
    await loadLibrary();
  } catch (error) {
    console.error(`The WebTransport library didn't load (${error.message}), so gameplay can't be relayed. Run npm install again and look for errors from quico.`);
  }
  const chosen = process.env.TUNNEL;
  if (chosen === "none") return console.log(`No tunnel (TUNNEL=none). Point your https address (a domain you own, say) at http://localhost:${PORT} and paste it into Settings.`);
  if (chosen && !TUNNELS[chosen]) return console.error(`Unknown TUNNEL=${chosen}. Use one of: ${Object.keys(TUNNELS).join(", ")}, none.`);
  console.log("Opening a tunnel…");
  startTunnel(chosen || "cloudflared", Boolean(chosen));
});
process.on("SIGINT", () => {
  tunnel?.kill();
  process.exit(0);
});
