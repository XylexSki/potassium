// /chat: the Chat tab's WebSocket. Everyone online is in every room; the page shows one room at a time,
// and everyone sees who's online.
// The last messages of each room are kept in memory only, so they're gone when the server restarts
// (on Render's free plan, that's also when it goes to sleep).
//
// To add a room, add a line to ROOMS. The page builds its room list from it.
import { WebSocketServer, WebSocket } from "ws";

export const CHAT_PATH = "/chat";
const ROOMS = [
  { id: "general", name: "general", about: "Talk about anything." },
  { id: "games", name: "games", about: "Tips, requests and high scores." },
];
const KEEP = 100; // messages kept per room
const MAX_TEXT = 500;
const BURST = 5; // at most 5 messages
const PER_MS = 10_000; // every 10 seconds, per person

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

export function createChat() {
  const history = new Map(ROOMS.map((room) => [room.id, []]));
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const send = (ws, msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
  const everyone = (msg) => wss.clients.forEach((ws) => send(ws, msg));
  const names = new Map(); // connection -> username, for everyone who picked one
  // Who's here: every username once, and how many are reading without one.
  const online = () => {
    const list = [...new Set(names.values())].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    everyone({ type: "online", count: wss.clients.size, guests: wss.clients.size - names.size, names: list });
  };

  wss.on("connection", (ws) => {
    let name = null;
    const sent = []; // times of this person's recent messages
    ws.on("error", () => {}); // a broken connection just closes
    ws.on("close", () => {
      names.delete(ws);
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
        if (name) names.set(ws, name);
        else names.delete(ws);
        send(ws, name ? { type: "joined", name } : { type: "error", text: "Usernames are 2 to 20 letters, numbers, spaces, dots, dashes or underscores." });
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
      const line = { room: msg.room, name, text, at: now };
      list.push(line);
      if (list.length > KEEP) list.shift();
      everyone({ type: "msg", ...line });
    });
  });

  // Returns true when it took the upgrade request.
  return function handleChatUpgrade(req, socket, head) {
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
  };
}
