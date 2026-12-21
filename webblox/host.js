// Host page for Roblox's own browser client (binary type WebClientApp, pulled
// into vendor/webblox/engine by scripts/fetch-webblox.mjs).
//
// 1. Answers sw.js: every cross-origin request the engine makes arrives here
//    and goes out over Wisp through epoxy, which runs TLS in this page, so the
//    Wisp server never sees the session. Cookies live in a jar in localStorage.
// 2. Takes the Roblox session (.ROBLOSECURITY) from a Scramjet 2 browser on
//    this origin, if you signed in to roblox.com there, or asks for it.
// 3. Boots WasmPlayer.js the way Roblox's WasmLoader.js does, pointed at the
//    engine on this server.
//
// ?placeId=<id> joins that experience (&gameInstanceId=<job id> one server of
// it); without a place the page is a launcher. With a Scramjet 2 proxy,
// roblox.com's Play button opens this page (integrations/scramjet/plugin.ts).

const ROOT = new URL("./", import.meta.url);
// Potassium: the Roblox tab passes its Roblox settings in the link (?mem= and ?relayServer=), since
// this tab's storage can differ from the page that opened it. Kept for the joins that follow.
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
// Potassium: Settings > Roblox > Relay server, another server with /wisp/ and /blox-relay
// (home-relay.mjs on a computer at home, or another Potassium site), as its https:// address
// (http:// only on this computer), or this site's /relay-via/<host> when only this site gets
// through. Roblox requests and gameplay then both go through it, so Roblox sees that server's
// connection. Unset, this site's own server does both.
const RELAY_SERVER = (() => {
  try {
    const url = new URL(localStorage.getItem("potassium.robloxRelayServer"));
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    return url.protocol === "https:" || local ? url.origin + url.pathname.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
})();
const RELAY_WS = RELAY_SERVER && RELAY_SERVER.replace(/^http/, "ws");
const RELAY_NAME = RELAY_SERVER && RELAY_SERVER.replace(/^https?:\/\//, "");
// Game-server traffic goes through the relay first (the relay server's, else this site's
// /blox-relay) and straight to Roblox when that doesn't connect: engine-auto/ is the engine
// with webblox/relay.js in front of WebClient.js. The engine's worker threads can't read
// this page's storage, so the relay server goes in the path.
const base64url = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// ?route=direct (a test, kept in the link): only this device's own connection, no relay, while
// Roblox requests still go through the relay server. Tells a refused relay from a refused game.
const DIRECT_ONLY = new URL(location.href).searchParams.get("route") === "direct";
const ENGINE_BASE = DIRECT_ONLY
  ? new URL("engine", ROOT).href
  : new URL(`engine-auto${RELAY_SERVER ? `~${base64url(`${RELAY_WS}/blox-relay`)}` : ""}`, ROOT).href;
const JAR_KEY = "blox.cookies";
const MANUAL_KEY = "blox.manual";
// ?placeId=…&gameInstanceId=…: join that server of the place (roblox.com's
// Join on a server or a friend). The id is a job id, a UUID in practice.
const JOIN_SERVER = (() => {
  const params = new URLSearchParams(location.search);
  const placeId = params.get("placeId");
  const serverId = params.get("gameInstanceId");
  return placeId && serverId && /^[A-Za-z0-9-]{1,64}$/.test(serverId) ? { placeId, serverId } : null;
})();
const SESSION = ".ROBLOSECURITY";
const SESSION_PREFIX = "_|WARNING:-DO-NOT-SHARE-THIS.";
const SESSION_CHECK = "https://users.roblox.com/v1/users/authenticated";
const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
// Dropped from what the engine sent: the browser's own values describe this
// page, not www.roblox.com, and epoxy sets length and host itself.
const DROP_REQUEST = new Set(["cookie", "content-length", "host", "origin", "referer", "connection"]);
// Dropped from what Roblox sent: epoxy already decoded the body, the cookies
// went into the jar, and the CORS and isolation headers are set by sw.js.
const DROP_RESPONSE = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "cross-origin-opener-policy",
  "cross-origin-embedder-policy", "cross-origin-resource-policy", "strict-transport-security",
]);

// Potassium: Settings > Roblox memory limit. The engine runs on one fixed-size shared
// WebAssembly memory (about 2 GB by default); a smaller one caps how much it can use.
// Bigger games may run out of memory and stop under a low limit. Chromebooks with
// 4 GB or less, and 32-bit Chrome on some ARM Chromebooks, often can't reserve the
// full size in one piece, so a failed reservation steps down instead of stopping.
const MIN_MEMORY_MB = 1000;
(function capRobloxMemory() {
  let mb = NaN;
  try {
    mb = Number(localStorage.getItem("potassium.robloxMemory"));
  } catch {}
  const toPages = (megabytes) => Math.floor((megabytes * 1024 * 1024) / 65536);
  const cap = Number.isFinite(mb) && mb >= MIN_MEMORY_MB && mb < 2000 ? toPages(mb) : Infinity;
  const Native = WebAssembly.Memory;
  function Capped(descriptor) {
    if (!descriptor || !descriptor.shared) return new Native(descriptor);
    let pages = Math.min(descriptor.initial, cap);
    for (;;) {
      try {
        const memory = pages >= descriptor.initial ? new Native(descriptor) : new Native({ ...descriptor, initial: pages, maximum: Math.min(descriptor.maximum ?? pages, pages) });
        if (pages < descriptor.initial) {
          const used = Math.round((pages * 65536) / 1048576);
          console.log(`[blox] Roblox memory limited to ${used} MB`);
          if (pages < cap) note(`This device couldn't give Roblox its usual memory, so it runs with ${used} MB. Bigger games may stop.`);
        }
        return memory;
      } catch (error) {
        if (!(error instanceof RangeError) || pages <= toPages(MIN_MEMORY_MB)) throw error;
        pages = Math.max(toPages(MIN_MEMORY_MB), Math.floor(pages * 0.8));
      }
    }
  }
  Capped.prototype = Native.prototype;
  WebAssembly.Memory = Capped;
})();

const status = document.getElementById("status");
const say = (text) => {
  status.textContent = text;
};

// Potassium: how the join went (route, address, relay), listed under Roblox's own error
// (such as 279), since a school Chromebook usually has no developer console to read it in.
function note(text) {
  if (document.querySelectorAll(".potassium-note").length >= 12) return;
  const p = document.createElement("p");
  p.className = "potassium-note";
  p.textContent = text;
  document.getElementById("loading-error-leave").before(p);
}
new BroadcastChannel("potassium-relay").onmessage = (event) => note(`${RELAY_SERVER ? `Relay server (${RELAY_NAME})` : "Potassium's relay"}: ${event.data}`);

// ---- Wisp transport ---------------------------------------------------------

// Potassium: the Wisp server beside the gameplay relay (the relay server's, else this site's),
// since Roblox may only let a game connection in from the address that asked to join.
const WISP = RELAY_SERVER ? `${RELAY_WS}/wisp/` : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
// Epoxy waits forever on a Wisp server that never answers; give up instead.
const REQUEST_TIMEOUT_MS = 30_000;

const transport = (async () => {
  const { default: EpoxyTransport } = await import(new URL("epoxy.mjs", ROOT).href);
  const epoxy = new EpoxyTransport({ wisp: WISP });
  await epoxy.init();
  return epoxy;
})();

// ---- Cookie jar ---------------------------------------------------------------
// { name, value, domain, hostOnly, path, expires (ms, 0 = session) }

function readJar() {
  try {
    const jar = JSON.parse(localStorage.getItem(JAR_KEY) || "[]");
    return Array.isArray(jar) ? jar.filter((c) => !c.expires || c.expires > Date.now()) : [];
  } catch {
    return [];
  }
}

function writeJar(jar) {
  localStorage.setItem(JAR_KEY, JSON.stringify(jar));
}

function domainMatches(host, cookie) {
  return host === cookie.domain || (!cookie.hostOnly && host.endsWith(`.${cookie.domain}`));
}

function pathMatches(path, cookiePath) {
  return path === cookiePath || path.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
}

function cookieHeader(url) {
  return readJar()
    .filter((c) => domainMatches(url.hostname, c) && pathMatches(url.pathname, c.path))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function putCookie(jar, cookie) {
  const kept = jar.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
  if (!cookie.expires || cookie.expires > Date.now()) kept.push(cookie);
  return kept;
}

function parseSetCookie(url, line) {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: url.hostname,
    hostOnly: true,
    path: "/",
    expires: 0,
  };
  let maxAge = null;
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at < 0 ? "" : attribute.slice(at + 1).trim();
    if (key === "domain" && value) {
      const domain = value.replace(/^\./, "").toLowerCase();
      // A host may only set cookies for itself or a parent domain.
      if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return null;
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (key === "path" && value.startsWith("/")) {
      cookie.path = value;
    } else if (key === "expires") {
      const time = Date.parse(value);
      if (Number.isFinite(time)) cookie.expires = time;
    } else if (key === "max-age" && /^-?\d+$/.test(value)) {
      maxAge = Number(value);
    }
  }
  // Max-Age wins over Expires; zero or less deletes the cookie.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 1 : Date.now() + maxAge * 1000;
  return cookie;
}

// `manual`: pasted here rather than taken from the Scramjet browser.
function storeSession(value, manual) {
  let jar = readJar().filter((c) => c.name !== SESSION);
  jar = putCookie(jar, { name: SESSION, value, domain: "roblox.com", hostOnly: false, path: "/", expires: 0 });
  writeJar(jar);
  localStorage.setItem(MANUAL_KEY, manual ? "1" : "0");
}

function forgetSession() {
  writeJar(readJar().filter((c) => c.name !== SESSION));
}

const savedSession = () => readJar().find((c) => c.name === SESSION)?.value ?? null;

// ---- Requests -----------------------------------------------------------------

// Roblox's game servers are reached over WebTransport at *.qdmux.roblox.com.
// gamejoin only returns that name (gameFqdn) to the web client; with a native
// client's user agent it returns the UDMUX relay and a net stack token
// instead, from which the name is derived. Both rules are taken from a working
// deployment of this client, not from Roblox documentation.
function nativeUserAgent(value) {
  return value.replace(/Roblox\/Web\s+\w+\s+Desktop/, "Roblox/WinInet").replace(/\s*Browser\/\S+/, "");
}

function qdmuxFqdn(joinScript) {
  const udmux = joinScript.UdmuxEndpoints?.[0];
  const netStackToken = String(joinScript.NetStackTokenValue || "");
  if (!udmux || !netStackToken || !joinScript.MachineAddress || !joinScript.NetStackPort) return null;
  let token = netStackToken.toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(token)) {
    try {
      token = [...atob(netStackToken)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    } catch {
      return null;
    }
  }
  if (token.length !== 32) return null;
  const relay = String(udmux.Address).split(".").map(Number);
  const machine = String(joinScript.MachineAddress).split(".").map(Number);
  const octets = (list) => list.length === 4 && list.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  if (!octets(relay) || !octets(machine)) return null;
  relay[3] += 1;
  if (relay[3] > 255) return null;
  const hex = (list) => list.map((n) => n.toString(16).padStart(2, "0")).join("");
  // The port as 2 bytes (4 hex digits), as the engine's own generator writes it.
  return `${token}-${hex(machine)}-${Number(joinScript.NetStackPort).toString(16).padStart(4, "0")}.${hex(relay)}.qdmux.roblox.com`;
}

function withGameFqdn(body) {
  try {
    const json = JSON.parse(new TextDecoder().decode(body));
    if (!json?.joinScript) return body;
    // Roblox may send the join script as JSON text inside the answer.
    const asText = typeof json.joinScript === "string";
    const script = asText ? JSON.parse(json.joinScript) : json.joinScript;
    if (script.gameFqdn) {
      note("Roblox's join answer gave the game server's address.");
      return body;
    }
    const fqdn = qdmuxFqdn(script);
    if (!fqdn) {
      note("Roblox's join answer had no game server address this page could work out.");
      return body;
    }
    note("This page worked out the game server's address from Roblox's join answer.");
    script.gameFqdn = fqdn;
    json.joinScript = asText ? JSON.stringify(script) : script;
    return new TextEncoder().encode(JSON.stringify(json)).buffer;
  } catch {
    return body;
  }
}

// roblox.com's Join on a server or a friend names one server (game instance).
// The engine always asks gamejoin for any server of the place; for that
// place's first join (not a teleport), ask for the named one instead.
function joinNamedServer(target, body) {
  if (!JOIN_SERVER || target.pathname !== "/v1/join-game" || !body) return body;
  try {
    const request = JSON.parse(new TextDecoder().decode(body));
    if (String(request.placeId) !== JOIN_SERVER.placeId || request.isTeleport) return body;
    target.pathname = "/v1/join-game-instance";
    return new TextEncoder().encode(JSON.stringify({ ...request, gameId: JOIN_SERVER.serverId })).buffer;
  } catch {
    return body;
  }
}

async function upstream({ url, method, headers, body }) {
  const target = new URL(url);
  const out = new Map();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (!DROP_REQUEST.has(key) && !key.startsWith("sec-")) out.set(key, value);
  }
  const roblox = ROBLOX_HOST.test(target.hostname);
  const gameJoin = roblox && target.hostname === "gamejoin.roblox.com" && method === "POST";
  out.set("origin", roblox ? "https://www.roblox.com" : target.origin);
  out.set("referer", roblox ? "https://www.roblox.com/" : `${target.origin}/`);
  if (gameJoin) {
    out.set("rbx-user-agent", "Roblox/Darwin");
    body = joinNamedServer(target, body);
  } else if (roblox && out.has("rbx-user-agent")) {
    out.set("rbx-user-agent", nativeUserAgent(out.get("rbx-user-agent")));
  }
  const cookies = cookieHeader(target);
  if (cookies) out.set("cookie", cookies);

  const epoxy = await transport;
  let timer;
  const response = await Promise.race([
    epoxy.request(target, method, body && body.byteLength ? body : null, [...out], undefined),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer from ${target.hostname} through the Wisp server ${WISP} in ${REQUEST_TIMEOUT_MS / 1000}s`)),
        REQUEST_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  let data = await new Response(response.body).arrayBuffer();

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
  if (gameJoin && response.status === 200) data = withGameFqdn(data);
  return { status: response.status, statusText: response.statusText, headers: kept, body: data };
}

navigator.serviceWorker.addEventListener("message", async (event) => {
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
navigator.serviceWorker.startMessages();

// ---- Session ------------------------------------------------------------------

async function sessionAccepted() {
  const result = await upstream({ url: SESSION_CHECK, method: "GET", headers: [], body: null });
  return result.status === 200;
}

// A Scramjet 2 browser on this origin (its controller) keeps its cookie jar in
// IndexedDB, so signing in to roblox.com there leaves .ROBLOSECURITY where
// this page can read it. Never creates the database when it is missing.
function proxySession() {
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
  if (typeof dump !== "string") return null;
  let cookies;
  try {
    cookies = JSON.parse(dump);
  } catch {
    return null;
  }
  for (const cookie of Object.values(cookies ?? {})) {
    if (cookie?.name !== SESSION || typeof cookie.value !== "string" || !cookie.value) continue;
    if (/^\.?(?:[^.]+\.)*roblox\.com$/i.test(String(cookie.domain))) return cookie.value;
  }
  return null;
}

// Puts a candidate session in the jar and keeps it only if Roblox accepts it.
async function trySession(value, manual) {
  storeSession(value, manual);
  if (await sessionAccepted()) return true;
  forgetSession();
  return false;
}

// Joining needs a signed-in account (gamejoin answers 524 "Not authorized"
// otherwise), so this runs before the engine starts and only then.
// Potassium: the email one-time code sign-in happens on Roblox's real sign-in page,
// opened in Potassium's Browser tab (a Scramjet proxy on this origin). Its cookie
// jar is shared with this page (proxySession), so this dialog watches for the
// sign-in and carries on by itself once Roblox accepts it.
const POTASSIUM_LOGIN = `/?browse=${encodeURIComponent("https://www.roblox.com/login")}#b`;

// Resolves true once signed in; false if closed from the launcher's Sign in button.
function askForSession(expired) {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "session";
    shade.innerHTML = `
      <form novalidate aria-labelledby="session-title">
        <h1 id="session-title"></h1>
        <p>Sign in with a code sent to your email. This opens Roblox's sign-in page in a new Potassium tab: enter your username, then choose <b>Email me a one-time code</b>. This page continues by itself once you're signed in.</p>
        <button type="button" class="email">Sign in with an email code</button>
        <p class="waiting" role="status" hidden></p>
        <div class="or"><span>or paste your <code>.ROBLOSECURITY</code> cookie</span></div>
        <input name="cookie" type="password" autocomplete="off" spellcheck="false" aria-label=".ROBLOSECURITY cookie" aria-describedby="session-error">
        <p class="hint">It stays in this browser and is sent only to Roblox, encrypted end to end.</p>
        <p class="error" id="session-error" role="alert"></p>
        <div class="actions">
          <button type="button" class="secondary">Back</button>
          <button type="submit">Sign in</button>
        </div>
      </form>`;
    const form = shade.querySelector("form");
    const input = form.querySelector("input");
    const error = form.querySelector(".error");
    const waiting = form.querySelector(".waiting");
    const email = form.querySelector("button.email");
    const back = form.querySelector("button.secondary");
    const submit = form.querySelector('button[type="submit"]');
    form.querySelector("h1").textContent = expired ? "Your Roblox session expired" : "Sign in to Roblox";
    let done = false;
    let watcher = null;
    const tried = new Set();
    const finish = (signedIn = true) => {
      if (done) return;
      done = true;
      clearInterval(watcher);
      shade.remove();
      resolve(signedIn);
    };
    const fail = (text) => {
      error.textContent = text;
      input.setAttribute("aria-invalid", "true");
      input.focus();
    };
    input.addEventListener("input", () => {
      error.textContent = "";
      input.removeAttribute("aria-invalid");
    });
    // On the launcher Back just closes the dialog; while joining it leaves the game.
    back.addEventListener("click", () => (document.querySelector(".launcher") ? finish(false) : location.assign(ROOT.href)));

    // Watches the Browser tab's cookie jar for a new Roblox sign-in.
    let checking = false;
    async function lookForSignIn() {
      if (done || checking) return;
      checking = true;
      let value = null;
      try {
        value = await proxySession();
        if (!value || tried.has(value)) return;
        tried.add(value);
        waiting.textContent = "Found your sign-in. Checking it with Roblox…";
        if (await trySession(value, false)) return finish();
        waiting.textContent = "That sign-in didn't work. Try signing in again in the Potassium tab.";
      } catch (err) {
        // A network hiccup: let the next check try the same sign-in again.
        if (value) tried.delete(value);
        forgetSession();
        waiting.textContent = `Couldn't reach Roblox: ${err.message || err}`;
      } finally {
        checking = false;
      }
    }
    email.addEventListener("click", () => {
      const tab = window.open(POTASSIUM_LOGIN, "_blank");
      waiting.hidden = false;
      waiting.textContent = tab
        ? "Waiting for you to sign in in the Potassium tab…"
        : "Your browser blocked the new tab. Allow pop-ups for this site, then try again.";
      if (!watcher) watcher = setInterval(lookForSignIn, 2500);
    });
    // Coming back to this tab checks right away.
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && watcher) lookForSignIn();
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const pasted = input.value.trim().replace(/^\.ROBLOSECURITY=/, "");
      if (pasted && !pasted.startsWith(SESSION_PREFIX)) return fail("That isn't a .ROBLOSECURITY value.");
      const value = pasted || (await proxySession());
      if (!value) return fail("Press “Sign in with an email code” above, or paste your .ROBLOSECURITY.");
      submit.disabled = true;
      let accepted = false;
      try {
        accepted = await trySession(value, Boolean(pasted));
      } catch (err) {
        forgetSession();
        submit.disabled = false;
        return fail(`Couldn't reach Roblox: ${err.message || err}`);
      }
      submit.disabled = false;
      if (!accepted) return fail(pasted ? "Roblox rejected that session." : "Your sign-in in the Potassium Browser has expired. Sign in again with an email code.");
      finish();
    });
    document.body.append(shade);
    email.focus();
  });
}

// Signing in on roblox.com in the Scramjet browser is the usual way in, so that
// session wins (an account switched there follows here), unless one was
// pasted here on purpose. The other is the fallback.
async function ensureSession() {
  const saved = savedSession();
  const manual = localStorage.getItem(MANUAL_KEY) === "1";
  const proxied = await proxySession();
  const order = manual ? [saved, proxied] : [proxied, saved];
  for (const value of new Set(order.filter(Boolean))) {
    if (await trySession(value, value === saved && manual)) return true;
  }
  return askForSession(saved !== null);
}

// ---- Launcher -----------------------------------------------------------------

const GAME_LINK = /roblox\.com\/(?:[a-z]{2}\/)?games\/([1-9]\d{0,18})/i;

function placeFromInput(text) {
  const value = text.trim();
  if (/^[1-9]\d{0,18}$/.test(value)) return value;
  return GAME_LINK.exec(value)?.[1] ?? null;
}

async function robloxJson(url) {
  const result = await upstream({ url, method: "GET", headers: [["accept", "application/json"]], body: null });
  // Roblox limits requests per IP, and the IP it sees is the Wisp server's.
  if (result.status === 429) throw new Error(`Roblox is limiting requests from ${RELAY_SERVER ? "your relay server" : "Potassium's server"} just now. Try again in a minute.`);
  if (result.status !== 200) throw new Error(`Roblox answered HTTP ${result.status}`);
  return JSON.parse(new TextDecoder().decode(result.body));
}

async function searchGames(query) {
  const search = await robloxJson(
    `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(query)}&sessionId=${crypto.randomUUID()}&pageType=all`,
  );
  const games = (search.searchResults ?? [])
    .filter((group) => group.contentGroupType === "Game")
    .flatMap((group) => group.contents ?? [])
    .filter((game) => game.rootPlaceId && game.universeId)
    .slice(0, 30);
  if (!games.length) return [];
  const icons = await robloxJson(
    `https://thumbnails.roblox.com/v1/games/icons?universeIds=${games.map((game) => game.universeId).join(",")}&size=150x150&format=Webp&isCircular=false`,
  ).catch(() => ({ data: [] }));
  const iconOf = new Map((icons.data ?? []).map((icon) => [icon.targetId, icon.imageUrl]));
  return games.map((game) => ({
    placeId: String(game.rootPlaceId),
    name: game.name,
    creator: game.creatorName,
    playing: game.playerCount,
    icon: iconOf.get(game.universeId),
  }));
}

function play(placeId) {
  const url = new URL(location.href);
  url.search = `?placeId=${placeId}`;
  location.assign(url);
}

// Potassium: the launcher mirrors the Roblox tab on Potassium's home page. The rows
// come from Potassium's server (/blox-api/home, same origin, so the service worker
// leaves them alone), which also serves their icons.
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const ICONS = {
  back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
  search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
  signin: '<path d="m10 17 5-5-5-5"/><path d="M15 12H3"/><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/>',
  play: '<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>',
  chevron: '<path d="m9 18 6-6-6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function gameItem(game) {
  const item = el("li");
  const button = el("button", "lx-tile");
  button.type = "button";
  const image = el("img");
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  if (game.icon) image.src = game.icon;
  const meta = [
    game.creator,
    Number.isFinite(game.playing) ? `${compact.format(game.playing)} playing` : "",
    Number.isFinite(game.liked) ? `${game.liked}% liked` : "",
  ];
  button.append(image, el("span", "lx-name", game.name), el("span", "lx-meta", meta.filter(Boolean).join(" · ")));
  button.addEventListener("click", () => play(game.placeId));
  item.append(button);
  return item;
}

function gameRow(row, index) {
  const section = el("section", "lx-row");
  const head = el("div", "lx-row-head");
  const title = el("h3", null, row.title);
  const list = el("ul", "lx-tiles");
  title.id = `lx-row-${index}`;
  list.id = `lx-list-${index}`;
  section.setAttribute("aria-labelledby", title.id);
  head.append(title);
  list.append(...row.games.map(gameItem));
  if (row.games.length > 6) {
    const all = el("button", "lx-all");
    all.type = "button";
    all.setAttribute("aria-controls", list.id);
    const set = (open) => {
      all.setAttribute("aria-expanded", String(open));
      all.innerHTML = (open ? "Show less" : "See all") + icon("chevron");
      list.classList.toggle("all", open);
    };
    set(false);
    all.addEventListener("click", () => set(all.getAttribute("aria-expanded") !== "true"));
    head.append(all);
  }
  section.append(head, list);
  return section;
}

function showLauncher() {
  document.getElementById("loading-overlay").hidden = true;
  const launcher = el("main", "launcher");
  launcher.innerHTML = `
    <header class="lx-top">
      <a class="lx-icon" href="/#r" aria-label="Back to Potassium" title="Back to Potassium">${icon("back")}</a>
      <h1 class="lx-title">Roblox</h1>
      <form class="lx-search" role="search" autocomplete="off">
        ${icon("search")}
        <input type="search" placeholder="Search experiences" aria-label="Search experiences or paste a game link" spellcheck="false" autocapitalize="off" enterkeyhint="search">
      </form>
      <button type="button" class="lx-btn" data-signin>${icon("signin")}<span>Sign in</span></button>
    </header>
    <section class="lx-results" aria-labelledby="lx-results-title" hidden>
      <div class="lx-row-head">
        <h3 id="lx-results-title"></h3>
        <button type="button" class="lx-all lx-clear">${icon("close")}Clear</button>
      </div>
      <p class="lx-status" role="status"></p>
      <ul class="lx-tiles all"></ul>
    </section>
    <section class="lx-hero" aria-labelledby="lx-hero-title">
      <img class="lx-art" alt="" hidden>
      <div class="lx-hero-text">
        <p class="lx-kicker" hidden></p>
        <h2 id="lx-hero-title">Play Roblox right here</h2>
        <p class="lx-lede">Press any experience to join, or search above. Paste a game link to jump straight in. You'll sign in the first time you join.</p>
        <div class="lx-actions">
          <button type="button" class="lx-btn" data-signin>${icon("signin")}<span>Sign in</span></button>
          <button type="button" class="lx-btn ghost lx-play" hidden>${icon("play")}<span></span></button>
        </div>
        <p class="lx-note" role="status"></p>
      </div>
    </section>
    <div class="lx-rows"></div>`;
  const $ = (selector) => launcher.querySelector(selector);
  const form = $(".lx-search");
  const input = $(".lx-search input");
  const results = $(".lx-results");
  const status = $(".lx-status");
  const list = $(".lx-results .lx-tiles");
  const hero = $(".lx-hero");
  const rows = $(".lx-rows");
  const note = $(".lx-note");

  let search = 0;
  const clear = () => {
    search++;
    results.hidden = true;
    hero.hidden = false;
    list.replaceChildren();
    input.value = "";
    input.focus();
  };
  $(".lx-clear").addEventListener("click", clear);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const place = placeFromInput(input.value);
    if (place) return play(place);
    const query = input.value.trim();
    if (!query) return clear();
    const current = ++search;
    results.hidden = false;
    hero.hidden = true;
    $("#lx-results-title").textContent = `Results for “${query}”`;
    status.textContent = "Searching…";
    list.replaceChildren();
    try {
      const games = await searchGames(query);
      if (current !== search) return;
      status.textContent = games.length ? "" : "No experiences found. Try another name, or paste a game link.";
      list.replaceChildren(...games.map(gameItem));
    } catch (error) {
      if (current === search) status.textContent = `Search failed: ${error.message || error}`;
    }
  });

  // Uses a session already here (or from the Browser tab) before asking for one.
  const signIns = launcher.querySelectorAll("[data-signin]");
  const signedIn = () =>
    signIns.forEach((button) => {
      button.disabled = true;
      button.classList.add("done");
      button.innerHTML = `${icon("check")}<span>Signed in</span>`;
    });
  signIns.forEach((button) =>
    button.addEventListener("click", async () => {
      signIns.forEach((b) => (b.disabled = true));
      note.textContent = "Checking your Roblox session…";
      try {
        if (await ensureSession()) {
          note.textContent = "";
          return signedIn();
        }
        note.textContent = "";
      } catch (error) {
        note.textContent = `Couldn't reach Roblox: ${error.message || error}`;
      }
      signIns.forEach((b) => (b.disabled = false));
    }),
  );

  function placeholders() {
    rows.setAttribute("aria-busy", "true");
    rows.replaceChildren(
      ...["Quick join", "Top Trending", "Up-and-Coming"].map((title) => {
        const section = el("section", "lx-row");
        const head = el("div", "lx-row-head");
        const tiles = el("ul", "lx-tiles");
        head.append(el("h3", null, title));
        for (let i = 0; i < 7; i++) {
          const li = el("li");
          li.append(el("div", "lx-ghost"));
          tiles.append(li);
        }
        section.append(head, tiles);
        return section;
      }),
    );
  }
  async function loadGames() {
    placeholders();
    try {
      const response = await fetch("/blox-api/home");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const home = await response.json();
      rows.replaceChildren(...home.rows.map(gameRow));
      if (home.hero) {
        const kicker = $(".lx-kicker");
        kicker.textContent = `Trending now: ${home.hero.name}`;
        kicker.hidden = false;
        const playHero = $(".lx-play");
        playHero.querySelector("span").textContent = `Play ${home.hero.name}`;
        playHero.hidden = false;
        playHero.onclick = () => play(home.hero.placeId);
        const art = $(".lx-art");
        if (home.hero.banner) {
          art.onload = () => (art.hidden = false);
          art.src = home.hero.banner;
        }
      }
    } catch {
      const empty = el("p", "lx-empty", "Couldn’t load the game list right now. Search above still works.");
      const again = el("button", "lx-btn ghost", "Try again");
      again.type = "button";
      again.addEventListener("click", loadGames);
      empty.append(again);
      rows.replaceChildren(empty);
    } finally {
      rows.removeAttribute("aria-busy");
    }
  }

  document.body.append(launcher);
  loadGames();
  const query = new URLSearchParams(location.search).get("q");
  if (query) {
    input.value = query;
    form.requestSubmit();
  } else {
    input.focus();
  }
}

// ---- Boot ---------------------------------------------------------------------

async function controlled() {
  if (!("serviceWorker" in navigator)) throw new Error("This browser has no service worker support.");
  const swUrl = new URL("sw.js", ROOT).href;
  // Potassium: the site's own proxy worker (scope /) may control this page on its
  // first load, so wait for this folder's worker specifically.
  const ours = () => navigator.serviceWorker.controller?.scriptURL === swUrl;
  await navigator.serviceWorker.register(swUrl, { scope: ROOT.pathname });
  await navigator.serviceWorker.ready;
  if (ours()) return sessionStorage.removeItem("blox.reloaded");
  // First visit: the worker claims this page once it activates.
  await new Promise((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
    setTimeout(resolve, 3000);
  });
  if (ours()) return sessionStorage.removeItem("blox.reloaded");
  if (!sessionStorage.getItem("blox.reloaded")) {
    sessionStorage.setItem("blox.reloaded", "1");
    location.reload();
    await new Promise(() => {});
  }
  throw new Error("The service worker did not take control of this page. Reload to try again.");
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.body.append(script);
  });
}

// The engine picks WebGPU whenever the browser has navigator.gpu and stops with
// "Unable to start Roblox" when it gets no usable adapter (common on Chromebooks
// and managed devices), so ask for WebGL then, as WasmPlayer.js's ?renderer= allows.
// shortcut: ?renderer= works only while the pinned flag FFlagWebClientRenderQueryParams
// is on; if a new engine turns it off, rewrite FFlagWasmPreferWebGPU in sw.js instead.
async function chooseRenderer() {
  const url = new URL(location.href);
  if (url.searchParams.has("renderer")) return;
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    // The same check WasmPlayer.js makes before it gives up on WebGPU.
    if (adapter?.features.has("texture-compression-bc") || adapter?.features.has("texture-compression-etc2")) return;
  } catch {}
  if (!document.createElement("canvas").getContext("webgl2")) {
    throw new Error("This browser can't draw Roblox: it has no WebGPU or WebGL 2. Turn on hardware acceleration (graphics acceleration) in the browser's settings, then reload.");
  }
  url.searchParams.set("renderer", "webgl");
  history.replaceState(history.state, "", url);
}

async function boot() {
  if (!window.crossOriginIsolated) {
    throw new Error("This page is not cross-origin isolated, so the engine cannot use shared memory.");
  }
  say("Connecting…");
  await controlled();
  await transport;
  const placeId = new URLSearchParams(location.search).get("placeId");
  // The engine only joins experiences: without a place it logs "no startup
  // place id" and exits, so pick one here first.
  if (!placeId || !/^[1-9]\d{0,18}$/.test(placeId)) return showLauncher();
  note(
    DIRECT_ONLY
      ? `Gameplay route: straight to Roblox from this device only (route=direct test). Roblox requests go through ${RELAY_SERVER ? `your relay server (${RELAY_NAME})` : "Potassium's server"}.`
      : `Gameplay route: through ${RELAY_SERVER ? `your relay server (${RELAY_NAME})` : "Potassium's relay"}, then straight to Roblox if the relay doesn't connect.`,
  );
  say("Checking your Roblox session…");
  await ensureSession();
  say("Starting…");
  await chooseRenderer();
  // What Roblox's WasmLoader.js leaves behind for WasmPlayer.js. channel null
  // keeps the engine on the production flags and channel.
  window.__wasmLoaderContext = { engineBase: ENGINE_BASE, channel: null, server: "prod" };
  await loadScript(`${ENGINE_BASE}/WasmPlayer.js`);
}

boot().catch((error) => {
  console.error("[blox]", error);
  document.getElementById("loading-overlay").classList.add("potassium-stopped");
  say(error.message || String(error));
});
