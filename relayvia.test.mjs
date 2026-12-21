import { test } from "node:test";
import assert from "node:assert/strict";
import { viaTarget, isPublic } from "./relayvia.js";

test("viaTarget passes on only a relay's endpoints, on public host names", () => {
  assert.deepEqual(viaTarget("/relay-via/fallen-aud.trycloudflare.com/blox-relay"), {
    host: "fallen-aud.trycloudflare.com", name: "fallen-aud.trycloudflare.com", port: undefined, test: false, path: "/blox-relay",
  });
  assert.equal(viaTarget("/relay-via/relay.example.com/wisp/").path, "/wisp/");
  assert.equal(viaTarget("/relay-via/relay.example.com/blox-relay/status?x=1").path, "/blox-relay/status");
  for (const bad of [
    "/relay-via/relay.example.com/anything",
    "/relay-via/relay.example.com/wisp/example.com:443",
    "/relay-via/relay.example.com:8443/wisp/",
    "/relay-via/127.0.0.1/wisp/",
    "/relay-via/localhost/wisp/",
    "/relay-via/user@relay.example.com/wisp/",
    "/elsewhere/relay.example.com/wisp/",
  ]) assert.equal(viaTarget(bad), null, bad);
});

test("isPublic turns away private and loopback addresses", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1"]) assert.equal(isPublic(a), false, a);
  for (const a of ["104.16.0.1", "74.220.48.219", "2606:4700::1"]) assert.equal(isPublic(a), true, a);
});
