// The Roblox page (/blox/): the launcher, signing in, and starting Roblox's own browser client
// (binary type WebClientApp, pulled into vendor/webblox/engine by scripts/fetch-webblox.mjs) the
// way Roblox's WasmLoader.js does. backend.js carries everything the engine sends to Roblox.
//
// ?placeId=<id> joins that experience (&gameInstanceId=<job id> one server of
// it); without a place the page is a launcher.
import { DIRECT_ONLY, ENGINE_BASE, RELAY_NAME, ROOT, forgetSession, onNote, proxySession, savedSession, sessionIsManual, transport, trySession, upstream } from "./backend.js";

const SESSION_PREFIX = "_|WARNING:-DO-NOT-SHARE-THIS.";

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
onNote(note);

// ---- Session ------------------------------------------------------------------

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
  const manual = sessionIsManual();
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
  if (result.status === 429) throw new Error(`Roblox is limiting requests from ${RELAY_NAME ? "your relay server" : "Potassium's server"} just now. Try again in a minute.`);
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
  try {
    document.documentElement.dataset.theme = localStorage.getItem("potassium.theme") || "default";
  } catch {}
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
      ? `Gameplay route: straight to Roblox from this device only (route=direct test). Roblox requests go through ${RELAY_NAME ? `your relay server (${RELAY_NAME})` : "Potassium's server"}.`
      : `Gameplay route: through ${RELAY_NAME ? `your relay server (${RELAY_NAME})` : "Potassium's relay"}, then straight to Roblox if the relay doesn't connect.`,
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
