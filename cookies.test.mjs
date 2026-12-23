// The Browser tab's cookie fixes in index.html, against stand-ins for the parts of Scramjet they change.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("index.html", import.meta.url), "utf8");
const window = {};
const cookiesFirst = vm.runInNewContext(`${html.slice(html.indexOf("window.__cachePlugin="), html.indexOf("function ensureController("))};cookiesFirst`, { window });
const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

test("a page the cache rebuilds keeps the cookies the site sent", async () => {
  const preresponse = {}, request = {}, taps = new Map();
  window.$scramjetUtils = {
    HttpCachePlugin: class {
      tap(hook, run) { taps.set(hook, run); }
      install(frame) {
        this.frame = frame;
        this.tap(request, () => "asked");
        this.tap(preresponse, async (ctx, props) => {
          await pause();
          if (ctx.keep) props.response = { rawHeaders: props.response.rawHeaders.filter(([name]) => name !== "Set-Cookie") };
        });
      }
    },
  };
  window.__cachePlugin().install({ fetchHandler: { hooks: { fetch: { preresponse, request } } } });
  assert.equal(taps.get(request)(), "asked");
  for (const keep of [true, false]) {
    const props = { response: { rawHeaders: [["Set-Cookie", "a=1"], ["content-type", "text/html"], ["Set-Cookie", "b=2"]] } };
    await taps.get(preresponse)({ keep }, props);
    assert.deepEqual(props.response.rawHeaders.filter(([name]) => name === "Set-Cookie").map(([, value]) => value), ["a=1", "b=2"]);
    assert.equal(props.response.rawHeaders.length, 3);
  }
});

test("a request waits for the cookie the page set just before it", async () => {
  const jar = [];
  const controller = { async loadSavedCookies() { await pause(); } };
  cookiesFirst(controller);
  // as in Scramjet's controller: load what's saved, then change the jar
  const set = async (cookie) => { await controller.loadSavedCookies(true); jar.push(cookie); };
  const request = async () => { await controller.loadSavedCookies(); return jar.join(); };
  assert.equal(await request(), "");
  set("a");
  assert.equal(await request(), "a");
  set("b");
  set("c");
  assert.equal(await request(), "a,b,c");
});
