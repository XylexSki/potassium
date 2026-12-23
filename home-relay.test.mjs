import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { WebSocket } from "ws";

test("the home relay's Wisp server only reaches Roblox and YouTube, on 443", { timeout: 20000 }, async (t) => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const relay = spawn(process.execPath, ["home-relay.mjs"], { cwd: import.meta.dirname, env: { ...process.env, PORT: String(port), TUNNEL: "none" } });
  t.after(() => relay.kill());
  await once(relay.stdout, "data");
  const ws = new WebSocket(`ws://127.0.0.1:${port}/wisp/`);
  t.after(() => ws.terminate());
  await once(ws, "open");

  // Wisp v1: a CONNECT packet per host, and the reasons in the CLOSE packets that come back.
  const refused = ["example.com:443", "www.youtube.com:80", "youtube.com.example.com:443", "evilgooglevideo.com:443", "accounts.google.com:443", "192.168.1.1:443", "localhost:443"];
  const allowed = ["www.youtube.com:443", "rr1---sn-test.googlevideo.com:443", "www.roblox.com:443"];
  const blocked = new Set();
  const all = [...allowed, ...refused];
  const done = new Promise((resolve) => ws.on("message", (data) => {
    if (data[0] !== 4 || data[5] !== 0x48) return; // 0x48: refused by the server's own rules
    blocked.add(all[data.readUInt32LE(1) - 1]);
    if (blocked.size >= refused.length) setTimeout(resolve, 500);
  }));
  all.forEach((target, i) => {
    const [host, to] = target.split(":");
    const head = Buffer.alloc(8);
    head[0] = 1;
    head.writeUInt32LE(i + 1, 1);
    head[5] = 1;
    head.writeUInt16LE(Number(to), 6);
    ws.send(Buffer.concat([head, Buffer.from(host)]));
  });
  await done;
  assert.deepEqual([...blocked].sort(), [...refused].sort());
});
