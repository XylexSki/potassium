// /chat: the Chat tab's WebSocket. Everyone online is in every room; the page shows one room at a time,
// and everyone sees who's online.
// The last messages of each room are kept in memory only, so they're gone when the server restarts
// (on Render's free plan, that's also when it goes to sleep).
//
// Profile pictures are sent once, when joining, and served from /chat/picture/<id>; messages and the
// online list carry only the id. They're kept in memory too, while someone online or a kept message
// uses them.
//
// To add a room, add a line to ROOMS. The page builds its room list from it.
import { createHash } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";

export const CHAT_PATH = "/chat";
export const PICTURE_PATH = "/chat/picture/";
const ROOMS = [
  { id: "general", name: "general", about: "Talk about anything." },
  { id: "games", name: "games", about: "Tips, requests and high scores." },
];
const KEEP = 100; // messages kept per room
const MAX_TEXT = 500;
const BURST = 5; // at most 5 messages
const PER_MS = 10_000; // every 10 seconds, per person
const MAX_PICTURE = 24_000; // characters of a picture's data: address
const MAX_SIDE = 128; // pixels

// Usernames: 2 to 20 letters, numbers, spaces, dots, dashes or underscores.
export function cleanName(value) {
  if (typeof value !== "string") return null;
  const name = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return /^[\p{L}\p{N} _.-]{2,20}$/u.test(name) ? name : null;
}

// Messages: one line, at most MAX_TEXT characters, without control characters or
// right-to-left overrides (which can make a message pretend to be from someone else).
export function cleanText(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
  return text && text.length <= MAX_TEXT ? text : null;
}

// Width and height from a PNG's or a still WebP's own header, or null.
function imageSize(bytes) {
  const text = (from, to) => bytes.toString("latin1", from, to);
  if (bytes.length < 30) return null;
  if (text(0, 8) === "\x89PNG\r\n\x1a\n" && text(12, 16) === "IHDR") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (text(0, 4) !== "RIFF" || text(8, 12) !== "WEBP") return null;
  const kind = text(12, 16);
  if (kind === "VP8 " && text(23, 26) === "\x9d\x01\x2a") return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  if (kind === "VP8L" && bytes[20] === 0x2f) return [(bytes.readUInt32LE(21) & 0x3fff) + 1, ((bytes.readUInt32LE(21) >>> 14) & 0x3fff) + 1];
  if (kind === "VP8X" && !(bytes[20] & 0x02)) return [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1];
  return null;
}

// A profile picture as the page sends it, a small PNG or WebP data: address, or null. The size comes
// from the file itself: a few kilobytes can unpack to a picture big enough to freeze everyone's tab.
export function cleanPicture(value) {
  if (typeof value !== "string" || value.length > MAX_PICTURE) return null;
  const [, type, data] = /^data:(image\/(?:png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value) ?? [];
  if (!data) return null;
  const bytes = Buffer.from(data, "base64");
  const size = imageSize(bytes);
  if (!size || size.some((side) => side < 1 || side > MAX_SIDE)) return null;
  return { id: createHash("sha256").update(bytes).digest("hex").slice(0, 32), type, bytes };
}

export function createChat() {
  const history = new Map(ROOMS.map((room) => [room.id, []]));
  const pictures = new Map(); // id -> { type, bytes }
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PICTURE + 4096 });
  const send = (ws, msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
  const everyone = (msg) => wss.clients.forEach((ws) => send(ws, msg));
  const people = new Map(); // connection -> { name, picture (id or null) }, for everyone who picked a username
  // Who's here: every username once, their pictures, and how many are reading without a username.
  const online = () => {
    const joined = [...people.values()];
    const list = [...new Set(joined.map((person) => person.name))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    const faces = Object.fromEntries(joined.filter((person) => person.picture).map((person) => [person.name, person.picture]));
    everyone({ type: "online", count: wss.clients.size, guests: wss.clients.size - people.size, names: list, pictures: faces });
    const used = new Set([...joined, ...[...history.values()].flat()].map((item) => item.picture));
    for (const id of pictures.keys()) if (!used.has(id)) pictures.delete(id);
  };

  wss.on("connection", (ws) => {
    let name = null;
    let picture = null;
    const sent = []; // times of this person's recent messages
    ws.on("error", () => {}); // a broken connection just closes
    ws.on("close", () => {
      people.delete(ws);
      online();
    });
    send(ws, { type: "hello", rooms: ROOMS, history: Object.fromEntries(history) });
    online();
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg?.type === "join") {
        name = cleanName(msg.name);
        const image = name && cleanPicture(msg.picture);
        picture = image ? image.id : null;
        if (image) pictures.set(image.id, image);
        if (name) people.set(ws, { name, picture });
        else people.delete(ws);
        send(ws, name ? { type: "joined", name, picture } : { type: "error", text: "Usernames are 2 to 20 letters, numbers, spaces, dots, dashes or underscores." });
        return online();
      }
      if (msg?.type !== "say") return;
      if (!name) return send(ws, { type: "error", text: "Pick a username first." });
      const list = history.get(msg.room);
      const text = cleanText(msg.text);
      if (!list || !text) return;
      const now = Date.now();
      while (sent.length && now - sent[0] > PER_MS) sent.shift();
      if (sent.length >= BURST) return send(ws, { type: "error", text: "You're sending messages too fast. Wait a few seconds." });
      sent.push(now);
      const line = { room: msg.room, name, picture, text, at: now };
      list.push(line);
      if (list.length > KEEP) list.shift();
      everyone({ type: "msg", ...line });
    });
  });

  // Express middleware for /chat/picture/<id>. A picture never changes under its id.
  function handlePicture(req, res, next) {
    if (!req.path.startsWith(PICTURE_PATH)) return next();
    const image = pictures.get(req.path.slice(PICTURE_PATH.length));
    if (!image) return res.status(404).set("cache-control", "no-store").end();
    res.set({
      "content-type": image.type,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
    res.end(image.bytes);
  }

  // Returns true when it took the upgrade request.
  function handleUpgrade(req, socket, head) {
    if ((req.url || "").split("?")[0] !== CHAT_PATH) return false;
    // Only pages from this site may join.
    const origin = req.headers.origin;
    let sameSite = true;
    try {
      if (origin) sameSite = new URL(origin).host === req.headers.host;
    } catch {
      sameSite = false;
    }
    if (!sameSite) socket.destroy();
    else wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    return true;
  }

  return { handleUpgrade, handlePicture };
}
