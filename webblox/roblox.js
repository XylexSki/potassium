// What Roblox's servers expect from this client: who it says it is, how joins are asked for and
// answered, and cookies. Plain functions with no page or network, tested by roblox.test.mjs;
// backend.js uses them. Adapted from x8rr/webblox-built (webblox/host.js) and ytsodacan/webblox
// (player/relay.js). None of it is documented by Roblox: it comes from working deployments.

export const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;

// Every request except a join says it comes from Roblox's Windows client, and so does a join that
// Roblox turned its web client away from (webClientRefused). The engine's own details (memory,
// screen, version) stay: with them Roblox picks game servers a browser can reach. Joining as a bare
// desktop client ("Roblox/Darwin") can get a server in a data centre with no WebTransport gateway,
// and the game then stops with error 279 (ytsodacan/webblox's README).
export const NATIVE_CLIENT = "Roblox/WinInet";
export function clientAgent(value) {
  return String(value ?? NATIVE_CLIENT)
    .replace(/Roblox\/Web\b(?:.*?\bDesktop\b)?/, NATIVE_CLIENT)
    .replace(/\s*Browser\/\S+/g, "")
    .trim();
}

// ---- Joining --------------------------------------------------------------------

const decode = (body) => JSON.parse(new TextDecoder().decode(body));
const encode = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;

// roblox.com's Join on a server or a friend names one server (game instance). The engine always
// asks gamejoin for any server of the place; for that place's first join (not a teleport), ask for
// the named one instead. Changes target's path and returns the body to send.
export function joinNamedServer(server, target, body) {
  if (!server || target.pathname !== "/v1/join-game" || !body) return body;
  try {
    const request = decode(body);
    if (String(request.placeId) !== server.placeId || request.isTeleport) return body;
    target.pathname = "/v1/join-game-instance";
    return encode({ ...request, gameId: server.serverId });
  } catch {
    return body;
  }
}

const ipv4 = (text) => {
  const octets = String(text).split(".").map(Number);
  return octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? octets : null;
};
const hex = (bytes) => bytes.map((n) => n.toString(16).padStart(2, "0")).join("");

// The game server's WebTransport name, <token>-<machine>-<port>.<gateway>.qdmux.roblox.com, or
// null. Each part is hex; the gateway is the address after the UDMUX relay's.
export function gameServerName(joinScript) {
  const gateway = ipv4(joinScript.UdmuxEndpoints?.[0]?.Address);
  const machine = ipv4(joinScript.MachineAddress);
  const port = Number(joinScript.NetStackPort);
  let token = String(joinScript.NetStackTokenValue ?? "");
  if (!/^[0-9a-f]{32}$/i.test(token)) {
    try {
      token = hex([...atob(token)].map((c) => c.charCodeAt(0)));
    } catch {
      return null;
    }
  }
  if (!gateway || gateway[3] === 255 || !machine || !port || token.length !== 32) return null;
  gateway[3]++;
  // The port as 2 bytes (4 hex digits), as the engine's own generator writes it.
  return `${token.toLowerCase()}-${hex(machine)}-${port.toString(16).padStart(4, "0")}.${hex(gateway)}.qdmux.roblox.com`;
}

// Roblox leaves gameFqdn, the name the engine connects to, out of a native client's join answer.
// Returns the answer with it filled in, what happened ("given", "derived", "missing", or null for
// an answer that isn't a join yet: Roblox still finding a server, or turning the join down), and
// the addresses Roblox sent, for the page to show under a failed join.
export function withGameServer(body) {
  try {
    const answer = decode(body);
    if (!answer?.joinScript) return { body, server: null };
    // Roblox may send the join script as JSON text inside the answer.
    const asText = typeof answer.joinScript === "string";
    const script = asText ? JSON.parse(answer.joinScript) : answer.joinScript;
    const { Address, Port } = script.UdmuxEndpoints?.[0] ?? {};
    const details = `UDMUX ${Address}:${Port}, NetStackPort ${script.NetStackPort}, ServerPort ${script.ServerPort}`;
    const derived = gameServerName(script);
    // Worked out from the same answer, Roblox's own name checks the rule in gameServerName().
    if (script.gameFqdn) return { body, server: "given", details: derived && derived !== script.gameFqdn ? `${details}; Roblox's name differs from the one this page works out` : details };
    if (!derived) return { body, server: "missing", details };
    script.gameFqdn = derived;
    return { body: encode({ ...answer, joinScript: asText ? JSON.stringify(script) : script }), server: "derived", details };
  } catch {
    return { body, server: null };
  }
}

// Whether Roblox turned its own web client away from a join, with why, or null. Browser play is a
// beta that reaches accounts and devices gradually, so another client may still be let in. Not an
// answer yet: 0 and 1 (still finding a server) and 6 (full, the engine waits for a place).
export function webClientRefused(status, body) {
  if (status !== 200) return status === 400 || status === 403 ? `HTTP ${status}` : null;
  try {
    const { status: join, message } = decode(body);
    if ([0, 1, 6].includes(join) || (join === 2 && ["given", "derived"].includes(withGameServer(body).server))) return null;
    return `status ${join}${message ? `: ${String(message).slice(0, 100)}` : ""}`;
  } catch {
    return null;
  }
}

// ---- Cookies ------------------------------------------------------------------------
// A jar is a list of { name, value, domain, hostOnly, path, expires (ms, 0 = session) }.

const fresh = (cookie) => !cookie.expires || cookie.expires > Date.now();
const domainMatches = (host, cookie) => host === cookie.domain || (!cookie.hostOnly && host.endsWith(`.${cookie.domain}`));
const pathMatches = (path, base) => path === base || path.startsWith(base.endsWith("/") ? base : `${base}/`);

export function cookieHeader(jar, url) {
  return jar
    .filter((c) => fresh(c) && domainMatches(url.hostname, c) && pathMatches(url.pathname, c.path))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

// The jar with this cookie in place of its older self, or without it when it has expired.
export function putCookie(jar, cookie) {
  const kept = jar.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
  return fresh(cookie) ? [...kept, cookie] : kept;
}

// One Set-Cookie line from url, or null when it isn't usable.
export function parseSetCookie(url, line) {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const cookie = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), domain: url.hostname, hostOnly: true, path: "/", expires: 0 };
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
