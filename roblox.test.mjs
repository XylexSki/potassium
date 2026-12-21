// node --test: how requests, joins and cookies are dressed for Roblox (webblox/roblox.js)
import test from "node:test";
import assert from "node:assert/strict";
import { clientAgent, cookieHeader, gameServerName, joinNamedServer, parseSetCookie, putCookie, webClientRefused, withGameServer } from "./webblox/roblox.js";

const encode = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const decode = (body) => JSON.parse(new TextDecoder().decode(body));
const token = "00112233445566778899aabbccddeeff";
const script = {
  MachineAddress: "10.37.2.74",
  NetStackPort: 1026,
  NetStackTokenValue: Buffer.from(token, "hex").toString("base64"),
  UdmuxEndpoints: [{ Address: "128.116.56.33", Port: 58483 }],
};
const name = `${token}-0a25024a-0402.80743822.qdmux.roblox.com`;

test("clientAgent relabels the web client as the Windows one and keeps its details", () => {
  assert.equal(
    clientAgent("Roblox/Web Linux Desktop RobloxApp/0.748.0.7481526 (4096MB; 1366x768) Browser/Chrome/142.0"),
    "Roblox/WinInet RobloxApp/0.748.0.7481526 (4096MB; 1366x768)",
  );
  assert.equal(clientAgent("Roblox/Web Chrome OS Desktop (4096MB)"), "Roblox/WinInet (4096MB)");
  assert.equal(clientAgent("Roblox/Web 0.748 (4096MB)"), "Roblox/WinInet 0.748 (4096MB)");
  assert.equal(clientAgent("Roblox/WinInet"), "Roblox/WinInet");
  assert.equal(clientAgent(undefined), "Roblox/WinInet");
});

test("gameServerName builds the WebTransport name from a native join answer", () => {
  assert.equal(gameServerName(script), name);
  assert.equal(gameServerName({ ...script, NetStackTokenValue: token.toUpperCase() }), name);
  for (const bad of [
    { UdmuxEndpoints: [] },
    { UdmuxEndpoints: [{ Address: "128.116.56.255" }] },
    { MachineAddress: "nowhere" },
    { NetStackPort: undefined },
    { NetStackTokenValue: "" },
    { NetStackTokenValue: "not base64!" },
  ]) assert.equal(gameServerName({ ...script, ...bad }), null, JSON.stringify(bad));
});

test("withGameServer fills in gameFqdn and leaves every other answer alone", () => {
  const derived = withGameServer(encode({ status: 2, joinScript: script }));
  assert.equal(derived.server, "derived");
  assert.equal(derived.details, "UDMUX 128.116.56.33:58483, NetStackPort 1026, ServerPort undefined");
  assert.deepEqual(decode(derived.body), { status: 2, joinScript: { ...script, gameFqdn: name } });
  const asText = withGameServer(encode({ status: 2, joinScript: JSON.stringify(script) }));
  assert.equal(JSON.parse(decode(asText.body).joinScript).gameFqdn, name);

  for (const [answer, server] of [
    [{ status: 2, joinScript: { gameFqdn: "x.qdmux.roblox.com" } }, "given"],
    [{ status: 2, joinScript: { ...script, UdmuxEndpoints: null } }, "missing"],
    [{ status: 0, joinScript: null }, null],
    [{ status: 12, message: "Playtesters Only" }, null],
  ]) {
    const body = encode(answer);
    const kept = withGameServer(body);
    assert.equal(kept.body, body);
    assert.equal(kept.server, server);
  }
  assert.doesNotMatch(withGameServer(encode({ status: 2, joinScript: { ...script, gameFqdn: name } })).details, /differs/);
  assert.match(withGameServer(encode({ status: 2, joinScript: { ...script, gameFqdn: "x.qdmux.roblox.com" } })).details, /differs/);
  const html = new TextEncoder().encode("<html>").buffer;
  assert.deepEqual(withGameServer(html), { body: html, server: null });
});

test("webClientRefused tells a refusal from a join still under way", () => {
  assert.equal(webClientRefused(200, encode({ status: 12, message: "Playtesters Only" })), "status 12: Playtesters Only");
  assert.equal(webClientRefused(403, encode({})), "HTTP 403");
  assert.equal(webClientRefused(200, encode({ status: 2, joinScript: { ...script, UdmuxEndpoints: null } })), "status 2");
  for (const answer of [{ status: 0 }, { status: 1 }, { status: 6 }, { status: 2, joinScript: script }, { status: 2, joinScript: { gameFqdn: name } }]) assert.equal(webClientRefused(200, encode(answer)), null);
  // Not about who asked: signed out, too many requests, Roblox down, not JSON.
  for (const status of [401, 429, 500]) assert.equal(webClientRefused(status, encode({})), null);
  assert.equal(webClientRefused(200, new TextEncoder().encode("<html>").buffer), null);
});

test("joinNamedServer asks for the named server of that place only", () => {
  const server = { placeId: "189707", serverId: "job-1" };
  const join = (body, wanted = server, path = "/v1/join-game") => {
    const target = new URL(`https://gamejoin.roblox.com${path}`);
    const sent = joinNamedServer(wanted, target, encode(body));
    return [target.pathname, decode(sent)];
  };
  assert.deepEqual(join({ placeId: 189707 }), ["/v1/join-game-instance", { placeId: 189707, gameId: "job-1" }]);
  assert.deepEqual(join({ placeId: 5 }), ["/v1/join-game", { placeId: 5 }]);
  assert.deepEqual(join({ placeId: 189707, isTeleport: true }), ["/v1/join-game", { placeId: 189707, isTeleport: true }]);
  assert.deepEqual(join({ placeId: 189707 }, null), ["/v1/join-game", { placeId: 189707 }]);
  assert.deepEqual(join({ placeId: 189707 }, server, "/v1/join-reserved-game"), ["/v1/join-reserved-game", { placeId: 189707 }]);
});

test("cookies go only to the hosts and paths they were set for, until they expire", () => {
  const url = new URL("https://auth.roblox.com/v2/login");
  let jar = putCookie([], parseSetCookie(url, "A=1; Domain=.roblox.com; Path=/; Secure; HttpOnly"));
  jar = putCookie(jar, parseSetCookie(url, "B=2=3; Path=/v2"));
  assert.equal(cookieHeader(jar, url), "A=1; B=2=3");
  assert.equal(cookieHeader(jar, new URL("https://auth.roblox.com/v2x")), "A=1");
  assert.equal(cookieHeader(jar, new URL("https://gamejoin.roblox.com/")), "A=1");
  assert.equal(cookieHeader(jar, new URL("https://notroblox.com/")), "");
  jar = putCookie(jar, parseSetCookie(url, "A=new; Domain=roblox.com"));
  assert.equal(cookieHeader(jar, new URL("https://www.roblox.com/")), "A=new");
  jar = putCookie(jar, parseSetCookie(url, "A=; Domain=roblox.com; Max-Age=0; Expires=Wed, 01 Jan 2098 00:00:00 GMT"));
  assert.equal(cookieHeader(jar, new URL("https://www.roblox.com/")), "");
  assert.equal(parseSetCookie(url, "A=1; Domain=example.com"), null);
  assert.equal(parseSetCookie(url, "nonsense"), null);
});
