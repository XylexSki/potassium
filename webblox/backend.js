// The Roblox page's backend: everything between Roblox's engine and Roblox. host.js is the page.
//
// - Requests: sw.js hands over every request the engine makes to Roblox. They go out over Wisp
//   through epoxy, which runs TLS in this page, so the Wisp server never sees the session. Cookies
//   live in a jar in localStorage. The engine's WebSockets to Roblox take the same way.
// - Gameplay: ENGINE_BASE picks the engine with the gameplay relay (relay.js) in front.
// - Both leave from the same server: the one in Settings > Roblox > Relay server, else this site.
//
// Built from x8rr/webblox-built (webblox/host.js) and ytsodacan/webblox (player/relay.js,
// player/shims.js).
import { ROBLOX_HOST, NATIVE_CLIENT, clientAgent, cookieHeader, joinNamedServer, parseSetCookie, putCookie, webClientRefused, withGameServer } from "./roblox.js";

export const ROOT = new URL("./", import.meta.url);

// ---- Settings ---------------------------------------------------------------------

// The Roblox tab passes its Roblox settings in the link (?mem= and ?relayServer=), since this
// tab's storage can differ from the page that opened it. Kept for the joins that follow.
(function takeSettings() {
  const url = new URL(location.href);
  for (const [param, key] of [
    ["mem", "potassium.robloxMemory"],
    ["relayServer", "potassium.robloxRelayServer"],
  ]) {
    const value = url.searchParams.get(param);
    if (value === null) continue;
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {}
    url.searchParams.delete(param);
  }
  history.replaceState(history.state, "", url);
})();

// Settings > Roblox > Relay server: another server with /wisp/ and /blox-relay (home-relay.mjs on
// a computer at home, or another Potassium site), as its https:// address (http:// only on this
// computer), or this site's /relay-via/<host> when only this site gets through.
const RELAY_SERVER = (() => {
  try {
    const url = new URL(localStorage.getItem("potassium.robloxRelayServer"));
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    return url.protocol === "https:" || local ? url.origin + url.pathname.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
})();
export const RELAY_NAME = RELAY_SERVER && RELAY_SERVER.replace(/^https?:\/\//, "");
const SERVER_NAME = RELAY_NAME ? "your relay server" : "Potassium's server";
const SERVER_WS = (RELAY_SERVER ?? location.origin).replace(/^http/, "ws");

// ?route=direct (a test, kept in the link): only this device's own connection to the game server,
// no relay, while Roblox requests still go through the relay server.
export const DIRECT_ONLY = new URL(location.href).searchParams.get("route") === "direct";
// blox.js puts relay.js in front of the engine under engine-auto/. The engine's worker threads
// can't read this page's storage, so another relay's address goes in the path.
const base64url = (text) => btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const ENGINE_BASE = new URL(DIRECT_ONLY ? "engine" : RELAY_SERVER ? `engine-auto~${base64url(`${SERVER_WS}/blox-relay`)}` : "engine-auto", ROOT).href;

// ?placeId=…&gameInstanceId=…: join that server of the place (roblox.com's Join on a server or a
// friend). The id is a job id, a UUID in practice.
const JOIN_SERVER = (() => {
  const params = new URLSearchParams(location.search);
  const placeId = params.get("placeId");
  const serverId = params.get("gameInstanceId");
  return placeId && serverId && /^[A-Za-z0-9-]{1,64}$/.test(serverId) ? { placeId, serverId } : null;
})();

// How a join went (route, address, relay), for the page to show under Roblox's own error.
let note = () => {};
export const onNote = (show) => {
  note = show;
};
new BroadcastChannel("potassium-relay").onmessage = (event) => note(`${RELAY_SERVER ? `Relay server (${RELAY_NAME})` : "Potassium's relay"}: ${event.data}`);
const JOIN_NOTES = {
  given: "Roblox's join answer gave the game server's address.",
  derived: "This page worked out the game server's address from Roblox's join answer.",
  missing: "Roblox's join answer had no game server address this page could work out.",
};

// ---- Cookie jar -------------------------------------------------------------------

// Settings > Sign out on Potassium's page reads and writes this key too.
const JAR_KEY = "blox.cookies";
// Set when the saved session was pasted here rather than taken from the Browser tab.
const MANUAL_KEY = "blox.manual";
const SESSION = ".ROBLOSECURITY";

function readJar() {
  try {
    const jar = JSON.parse(localStorage.getItem(JAR_KEY) || "[]");
    return Array.isArray(jar) ? jar.filter((c) => !c.expires || c.expires > Date.now()) : [];
  } catch {
    return [];
  }
}
const writeJar = (jar) => localStorage.setItem(JAR_KEY, JSON.stringify(jar));

// ---- Requests ---------------------------------------------------------------------

const WISP = `${SERVER_WS}/wisp/`;
// Epoxy waits forever on a Wisp server that never answers; give up instead.
const REQUEST_TIMEOUT_MS = 30_000;
// Dropped from what the engine sent: the browser's own values describe this page, not
// www.roblox.com, and epoxy sets length and host itself.
const DROP_REQUEST = new Set(["cookie", "content-length", "host", "origin", "referer", "connection"]);
// Dropped from what Roblox sent: epoxy already decoded the body, the cookies went into the jar,
// and the CORS and isolation headers are set by sw.js.
const DROP_RESPONSE = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "cross-origin-opener-policy",
  "cross-origin-embedder-policy", "cross-origin-resource-policy", "strict-transport-security",
]);

// Connects on first use: account.html usually has no session to check, so nothing to connect for.
let connecting = null;
export const transport = () =>
  (connecting ??= (async () => {
    const { default: EpoxyTransport } = await import(new URL("epoxy.mjs", ROOT).href);
    const epoxy = new EpoxyTransport({ wisp: WISP });
    await epoxy.init();
    return epoxy;
  })());

// The headers a request to target goes out with, as Roblox's own client on its own site: the
// Windows client on www.roblox.com, or its web client (on play.roblox.com) as the engine sent it.
function headersFor(target, sent, asWebClient = false, jar = readJar()) {
  const out = new Map();
  for (const [name, value] of sent) {
    const key = name.toLowerCase();
    if (!DROP_REQUEST.has(key) && !key.startsWith("sec-")) out.set(key, value);
  }
  const roblox = ROBLOX_HOST.test(target.hostname);
  const site = !roblox ? target.origin : asWebClient ? "https://play.roblox.com" : "https://www.roblox.com";
  out.set("origin", site);
  out.set("referer", `${site}/`);
  if (asWebClient) out.set("user-agent", navigator.userAgent);
  else if (roblox) {
    out.set("user-agent", NATIVE_CLIENT);
    if (out.has("rbx-user-agent") || target.hostname === "gamejoin.roblox.com") out.set("rbx-user-agent", clientAgent(out.get("rbx-user-agent")));
  }
  // Never the session over an unencrypted connection, where the Wisp server could read it.
  const cookies = /^(https|wss):$/.test(target.protocol) ? cookieHeader(jar, target) : "";
  if (cookies) out.set("cookie", cookies);
  return [...out];
}

async function send(target, method, headers, body) {
  const epoxy = await transport();
  let timer;
  const response = await Promise.race([
    // The library's own error, which it logs to the console, means nothing to someone reading the page.
    epoxy.request(target, method, body && body.byteLength ? body : null, headers, undefined).catch((cause) => {
      throw new Error(`no connection to ${target.hostname} through ${SERVER_NAME}`, { cause });
    }),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer from ${target.hostname} through the Wisp server ${WISP} in ${REQUEST_TIMEOUT_MS / 1000}s`)),
        REQUEST_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  const data = await new Response(response.body).arrayBuffer();

  let jar = null;
  const kept = [];
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    if (key === "set-cookie") {
      const cookie = parseSetCookie(target, value);
      if (cookie) jar = putCookie(jar ?? readJar(), cookie);
    } else if (key === "location") {
      kept.push([key, new URL(value, target).href]);
    } else if (!DROP_RESPONSE.has(key)) {
      kept.push([key, value]);
    }
  }
  if (jar) writeJar(jar);
  return { status: response.status, statusText: response.statusText, headers: kept, body: data };
}

// Joins go out as Roblox's web client, as the engine sends them: only that client is sure to get a
// game server with a browser gateway, and the server's name with it. When Roblox turns it away (its
// browser beta hasn't reached the account, say), this page joins as the Windows client from then on.
// The order comes from lolwutboi987/ro26.
let webClient = true;
const csrf = (headers) => headers.find(([name]) => name.toLowerCase() === "x-csrf-token")?.[1];

async function joinGame(target, headers, body) {
  body = joinNamedServer(JOIN_SERVER, target, body);
  const asWebClient = webClient && headers.some(([name, value]) => name.toLowerCase() === "rbx-user-agent" && /Roblox\/Web\b/.test(value));
  let answer = await send(target, "POST", headersFor(target, headers, asWebClient), body);
  // Roblox asking for a new token isn't a refusal: the engine repeats the join with it.
  if (answer.status === 403 && csrf(answer.headers) && csrf(answer.headers) !== csrf(headers)) return answer;
  const refused = asWebClient && webClientRefused(answer.status, answer.body);
  if (refused) {
    webClient = false;
    note(`Roblox turned its web client away (${refused}), so this page joins as its Windows client.`);
    answer = await send(target, "POST", headersFor(target, headers), body);
  }
  if (answer.status !== 200) return answer;
  const join = withGameServer(answer.body);
  if (join.server) {
    note(`Joined as Roblox's ${asWebClient && !refused ? "web" : "Windows"} client. ${join.details}.`);
    note(JOIN_NOTES[join.server]);
  }
  return { ...answer, body: join.body };
}

export async function upstream({ url, method, headers, body }) {
  const target = new URL(url);
  if (target.hostname === "gamejoin.roblox.com" && method === "POST") return joinGame(target, headers, body);
  return send(target, method, headersFor(target, headers), body);
}

// How long Roblox asks to wait after "too many requests": its own reset time, which is longer and
// truer than its retry-after when it sends both.
function waitFor(headers) {
  const seconds = ["x-ratelimit-reset", "retry-after"].map((name) => Number(headers.find(([key]) => key.toLowerCase() === name)?.[1])).find((n) => n > 0);
  return Math.min(Math.max(seconds ?? 60, 5), 120) * 1000;
}
function refusal({ status, headers }) {
  if (status !== 429) return new Error(`Roblox answered HTTP ${status}`);
  // Roblox limits requests per IP, and the IP it sees is the Wisp server's.
  const error = new Error(`Roblox is limiting requests from ${SERVER_NAME} just now. Try again in a minute.`);
  error.retryMs = waitFor(headers);
  return error;
}
const parsed = (body) => JSON.parse(new TextDecoder().decode(body));

export async function robloxJson(url) {
  const result = await upstream({ url, method: "GET", headers: [["accept", "application/json"]], body: null });
  if (result.status !== 200) throw refusal(result);
  return parsed(result.body);
}

navigator.serviceWorker?.addEventListener("message", async (event) => {
  const message = event.data;
  if (message?.type !== "blox-fetch") return;
  const [port] = event.ports;
  try {
    const result = await upstream(message);
    port.postMessage({ ok: true, ...result }, [result.body]);
  } catch (error) {
    console.error("[blox] relay failed:", message.method, message.url, error);
    port.postMessage({ ok: false, error: String(error?.message || error) });
  }
});
navigator.serviceWorker?.startMessages();

// ---- WebSockets -------------------------------------------------------------------

// A service worker never sees WebSockets, so the engine's own (Roblox's live notifications) would
// go out from this device, where Roblox may be blocked, and without the session. They're opened
// on the page's main thread, so standing in for WebSocket here covers them all.
class RobloxWebSocket extends EventTarget {
  binaryType = "blob";
  bufferedAmount = 0;
  extensions = "";
  protocol = "";
  readyState = WebSocket.CONNECTING;
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;
  #send = null;
  #close = null;

  constructor(target, protocols = []) {
    super();
    this.url = target.href;
    const failed = () => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.#fire(new Event("error"));
      this.#closed(1006, "", false);
    };
    transport().then((epoxy) => {
      if (this.readyState !== WebSocket.CONNECTING) return this.#closed(1006, "", false);
      [this.#send, this.#close] = epoxy.connect(
        target,
        [protocols].flat(),
        headersFor(target, []),
        () => {
          if (this.readyState !== WebSocket.CONNECTING) return this.#leave();
          this.readyState = WebSocket.OPEN;
          this.#fire(new Event("open"));
        },
        (data) => {
          if (this.readyState !== WebSocket.OPEN) return;
          if (typeof data !== "string" && this.binaryType === "blob") data = new Blob([data]);
          this.#fire(new MessageEvent("message", { data, origin: target.origin }));
        },
        (code, reason) => this.#closed(code ?? 1005, reason ?? "", true),
        failed,
      );
    }).catch(failed);
  }

  #fire(event) {
    this.dispatchEvent(event);
    this[`on${event.type}`]?.(event);
  }
  #closed(code, reason, wasClean) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.#fire(new CloseEvent("close", { code, reason, wasClean }));
  }
  // shortcut: epoxy (3.0.2 too) holds an idle WebSocket's last frame until its next write to any
  // stream, so a goodbye may go out late. Don't wait for Roblox's answer to it.
  #leave(code = 1000, reason = "") {
    this.#close(code, reason).catch(() => {}).then(() => this.#closed(code, reason, true));
  }

  send(data) {
    if (this.readyState === WebSocket.CONNECTING) throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    if (this.readyState !== WebSocket.OPEN) return;
    // Epoxy takes whole ArrayBuffers, not views.
    if (ArrayBuffer.isView(data)) data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer;
    this.#send(data).catch(() => {});
  }
  close(code, reason) {
    if (this.readyState >= WebSocket.CLOSING) return;
    const open = this.readyState === WebSocket.OPEN;
    this.readyState = WebSocket.CLOSING;
    if (open) this.#leave(code, reason);
  }
}
window.WebSocket = new Proxy(WebSocket, {
  construct(Native, [url, ...rest], self) {
    const target = URL.canParse(url, location.href) ? new URL(url, location.href) : null;
    return target && ROBLOX_HOST.test(target.hostname) ? new RobloxWebSocket(target, ...rest) : Reflect.construct(Native, [url, ...rest], self);
  },
});

// ---- Session ----------------------------------------------------------------------

export const savedSession = () => readJar().find((c) => c.name === SESSION)?.value ?? null;
const jarWith = (value) => putCookie(readJar().filter((c) => c.name !== SESSION), { name: SESSION, value, domain: "roblox.com", hostOnly: false, path: "/", expires: 0 });

// Who the saved session belongs to: { id, name, displayName, picture }, nothing that isn't on their
// public profile. The Roblox tab on Potassium's page shows it too, and Settings > Sign out removes it.
const USER_KEY = "blox.user";
export function savedUser() {
  try {
    return savedSession() && JSON.parse(localStorage.getItem(USER_KEY));
  } catch {
    return null;
  }
}
function saveUser(user) {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
  return user;
}

// Asks Roblox whose session this is. The jar changes only on a clear answer, since a game in another
// tab may be using it: the session goes in when Roblox accepts it, and out when Roblox rejects it.
// Returns the user, or null for a rejected session; throws when Roblox gave no answer to that.
export async function trySession(value, manual) {
  const target = new URL("https://users.roblox.com/v1/users/authenticated");
  const before = savedSession();
  const result = await send(target, "GET", headersFor(target, [], false, jarWith(value)), null);
  if (result.status === 401) {
    if (savedSession() === value) {
      writeJar(readJar().filter((c) => c.name !== SESSION));
      localStorage.removeItem(USER_KEY);
    }
    return null;
  }
  if (result.status !== 200) throw refusal(result);
  // When Roblox renewed the session in its answer, the jar already has the new one.
  if (savedSession() === before) writeJar(jarWith(value));
  localStorage.setItem(MANUAL_KEY, manual ? "1" : "0");
  const { id, name, displayName } = parsed(result.body);
  const known = savedUser();
  return saveUser({ id, name: name ?? "", displayName: displayName || name || "Signed in", picture: known?.id === id ? known.picture : null });
}

// The user signed in here, or null. Signing in on roblox.com in the Scramjet browser is the usual
// way in, so that session wins (an account switched there follows here), unless one was pasted here
// on purpose. The other is the fallback.
export async function checkSession() {
  const saved = savedSession();
  const manual = localStorage.getItem(MANUAL_KEY) === "1";
  const proxied = await proxySession();
  const order = manual ? [saved, proxied] : [proxied, saved];
  for (const value of new Set(order.filter(Boolean))) {
    const user = await trySession(value, value === saved && manual);
    if (user) return user;
  }
  return null;
}

// Adds the user's avatar picture, as an address on this site (bloxapi.js), which shows where
// Roblox's image servers are blocked.
export async function loadPicture(user) {
  const { data } = await robloxJson(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${user.id}&size=150x150&format=Png&isCircular=false`);
  return data?.[0]?.state === "Completed" ? saveUser({ ...user, picture: `/blox-api/img?u=${encodeURIComponent(data[0].imageUrl)}` }) : user;
}

// The Browser tab (Scramjet, on this origin) keeps its cookie jar in IndexedDB, so signing in to
// roblox.com there leaves .ROBLOSECURITY where this page can read it. Never creates the database
// when it is missing.
export function proxySession() {
  return new Promise((resolve) => {
    const open = indexedDB.open("__scramjet_controller");
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const finish = (value) => {
        db.close();
        resolve(value);
      };
      try {
        const get = db.transaction("state", "readonly").objectStore("state").get("cookies");
        get.onsuccess = () => finish(sessionFromDump(get.result?.cookies));
        get.onerror = () => finish(null);
      } catch {
        finish(null);
      }
    };
  });
}

// The controller stores CookieJar.dump(): JSON of { [key]: { name, value, domain, … } }.
function sessionFromDump(dump) {
  let cookies = null;
  try {
    cookies = JSON.parse(dump);
  } catch {}
  for (const cookie of Object.values(cookies ?? {})) {
    if (cookie?.name !== SESSION || typeof cookie.value !== "string" || !cookie.value) continue;
    if (/^\.?(?:[^.]+\.)*roblox\.com$/i.test(String(cookie.domain))) return cookie.value;
  }
  return null;
}
