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

export const transport = (async () => {
  const { default: EpoxyTransport } = await import(new URL("epoxy.mjs", ROOT).href);
  const epoxy = new EpoxyTransport({ wisp: WISP });
  await epoxy.init();
  return epoxy;
})();

// The headers a request to target goes out with, as Roblox's own client on its own site: the
// Windows client on www.roblox.com, or its web client (on play.roblox.com) as the engine sent it.
function headersFor(target, sent, asWebClient = false) {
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
  const cookies = /^(https|wss):$/.test(target.protocol) ? cookieHeader(readJar(), target) : "";
  if (cookies) out.set("cookie", cookies);
  return [...out];
}

async function send(target, method, headers, body) {
  const epoxy = await transport;
  let timer;
  const response = await Promise.race([
    epoxy.request(target, method, body && body.byteLength ? body : null, headers, undefined),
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
    transport.then((epoxy) => {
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
// Whether the saved session was pasted here rather than taken from the Browser tab.
export const sessionIsManual = () => localStorage.getItem(MANUAL_KEY) === "1";
export const forgetSession = () => writeJar(readJar().filter((c) => c.name !== SESSION));

// Puts a candidate session in the jar and keeps it only if Roblox accepts it.
export async function trySession(value, manual) {
  writeJar(putCookie(readJar().filter((c) => c.name !== SESSION), { name: SESSION, value, domain: "roblox.com", hostOnly: false, path: "/", expires: 0 }));
  localStorage.setItem(MANUAL_KEY, manual ? "1" : "0");
  const { status } = await upstream({ url: "https://users.roblox.com/v1/users/authenticated", method: "GET", headers: [], body: null });
  if (status === 200) return true;
  forgetSession();
  return false;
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
