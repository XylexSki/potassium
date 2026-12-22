// The Roblox page (/blox/): the launcher, signing in, and starting Roblox's own browser client
// (binary type WebClientApp, pulled into vendor/webblox/engine by scripts/fetch-webblox.mjs) the
// way Roblox's WasmLoader.js does. backend.js carries everything the engine sends to Roblox.
//
// ?placeId=<id> joins that experience (&gameInstanceId=<job id> one server of
// it); without a place the page is a launcher.
import { DIRECT_ONLY, ENGINE_BASE, RELAY_NAME, ROOT, checkSession, loadPicture, onNote, proxySession, robloxJson, savedSession, savedUser, transport, trySession } from "./backend.js";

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

// Resolves to the user once signed in; null if closed from the launcher's Sign in button.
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
    const finish = (user) => {
      if (done) return;
      done = true;
      clearInterval(watcher);
      shade.remove();
      resolve(user);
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
    back.addEventListener("click", () => (document.querySelector(".launcher") ? finish(null) : location.assign(ROOT.href)));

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
        const user = await trySession(value, false);
        if (user) return finish(user);
        waiting.textContent = "That sign-in didn't work. Try signing in again in the Potassium tab.";
      } catch (err) {
        // A network hiccup: let the next check try the same sign-in again.
        if (value) tried.delete(value);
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
      let user = null;
      try {
        user = await trySession(value, Boolean(pasted));
      } catch (err) {
        submit.disabled = false;
        return fail(`Couldn't reach Roblox: ${err.message || err}`);
      }
      submit.disabled = false;
      if (!user) return fail(pasted ? "Roblox rejected that session." : "Your sign-in in the Potassium Browser has expired. Sign in again with an email code.");
      finish(user);
    });
    document.body.append(shade);
    email.focus();
  });
}

// The signed-in user, asking for a sign-in when there's none here yet.
async function ensureSession() {
  const expired = savedSession() !== null;
  return (await checkSession()) ?? askForSession(expired);
}

// ---- Launcher -----------------------------------------------------------------

const GAME_LINK = /roblox\.com\/(?:[a-z]{2}\/)?games\/([1-9]\d{0,18})/i;

function placeFromInput(text) {
  const value = text.trim();
  if (/^[1-9]\d{0,18}$/.test(value)) return value;
  return GAME_LINK.exec(value)?.[1] ?? null;
}

// One page of Roblox's search results, and the token for the next one ("" after the last). The search
// goes out from this page with the user's own session: Roblox allows a signed-out address about one
// search a minute, and Potassium's server has many visitors. Icons and likes come from Potassium's server.
async function searchPage({ query, sessionId, token }) {
  const body = await robloxJson(
    `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(query)}${token && `&pageToken=${encodeURIComponent(token)}`}&sessionId=${sessionId}&pageType=all`,
  );
  const games = (body.searchResults ?? [])
    .filter((group) => group.contentGroupType === "Game")
    .flatMap((group) => group.contents ?? [])
    .filter((game) => game.rootPlaceId && game.universeId && !game.isSponsored)
    .slice(0, 200);
  const details = games.length
    ? await fetch(`/blox-api/games?ids=${games.map((game) => game.universeId).join(",")}`, { signal: AbortSignal.timeout(12_000) }).then((response) => (response.ok ? response.json() : {})).catch(() => ({}))
    : {};
  return {
    next: body.nextPageToken || "",
    games: games.map((game) => ({
      placeId: String(game.rootPlaceId),
      name: game.name,
      creator: game.creatorName,
      playing: game.playerCount,
      ...details[game.universeId],
    })),
  };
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
  if (game.creator) button.title = `${game.name} by ${game.creator}`;
  const meta = [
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
      <a class="lx-user" href="/#s-roblox" hidden><span class="lx-face" aria-hidden="true"></span><span class="lx-who"><b></b><small></small></span></a>
    </header>
    <p class="lx-note" role="status"></p>
    <section class="lx-results" aria-labelledby="lx-results-title" hidden>
      <div class="lx-row-head">
        <h3 id="lx-results-title"></h3>
        <button type="button" class="lx-all lx-clear">${icon("close")}Clear</button>
      </div>
      <p class="lx-status" role="status"></p>
      <ul class="lx-tiles all"></ul>
      <p class="lx-more" role="status"></p>
    </section>
    <section class="lx-hero" aria-labelledby="lx-hero-title">
      <img class="lx-art" alt="" hidden>
      <div class="lx-hero-text">
        <p class="lx-kicker" hidden></p>
        <h2 id="lx-hero-title">Play Roblox right here</h2>
        <p class="lx-lede">Press any experience to join, or search above. Paste a game link to jump straight in.<span class="lx-first"> You'll sign in the first time you join.</span></p>
        <div class="lx-actions">
          <button type="button" class="lx-btn" data-signin>${icon("signin")}<span>Sign in</span></button>
          <button type="button" class="lx-btn ghost lx-play" hidden>${icon("play")}<span></span></button>
        </div>
      </div>
    </section>
    <div class="lx-rows"></div>`;
  const $ = (selector) => launcher.querySelector(selector);
  const form = $(".lx-search");
  const input = $(".lx-search input");
  const results = $(".lx-results");
  const status = $(".lx-status");
  const list = $(".lx-results .lx-tiles");
  const more = $(".lx-more");
  const hero = $(".lx-hero");
  const rows = $(".lx-rows");
  const note = $(".lx-note");

  // The search on screen: Roblox's results, the next page each time the end of the list comes near,
  // then the games in Roblox's charts with those words. busy stays on once there's nothing more.
  let search = null;
  const tell = (text) => {
    const any = list.children.length > 0;
    status.textContent = any ? "" : text;
    more.textContent = any ? text : "";
  };
  const nearEnd = new IntersectionObserver((entries) => entries.at(-1).isIntersecting && nextPage(), { rootMargin: "0px 0px 900px" });
  // Observing anew reports where the end is now, even when it hasn't moved.
  const watchEnd = () => {
    search.busy = false;
    nearEnd.unobserve(more);
    nearEnd.observe(more);
  };
  function add(games) {
    const fresh = games.filter((game) => !search.seen.has(game.placeId) && search.seen.add(game.placeId));
    list.append(...fresh.map(gameItem));
    return fresh.length;
  }
  async function addPopular(current) {
    if (current.popular) return;
    current.popular = true;
    const found = await fetch(`/blox-api/popular?q=${encodeURIComponent(current.query)}`).then((response) => (response.ok ? response.json() : { games: [] })).catch(() => ({ games: [] }));
    if (current === search) add(found.games);
  }
  async function nextPage() {
    const current = search;
    if (!current || current.busy) return;
    current.busy = true;
    tell(list.children.length ? "Loading more…" : "Searching…");
    try {
      // A sign-in just made in the Browser tab: let the check below bring it here first.
      if (!savedSession()) await checked;
      if (current !== search) return;
      const page = await searchPage(current);
      if (current !== search) return;
      current.token = page.next;
      // Pages with nothing new, three in a row, count as the end.
      current.stale = add(page.games) ? 0 : current.stale + 1;
      if (current.token && current.stale < 3) {
        tell(list.children.length ? "" : "Searching…");
        return watchEnd();
      }
      await addPopular(current);
      if (current === search) tell(list.children.length ? "That’s everything Roblox found." : "No experiences found. Try another name, or paste a game link.");
    } catch (error) {
      if (current !== search) return;
      await addPopular(current);
      if (current !== search) return;
      if (error.retryMs) {
        tell(`Roblox limits how often you can search. More results in ${Math.round(error.retryMs / 1000)} seconds.`);
        setTimeout(() => current === search && watchEnd(), error.retryMs);
        return;
      }
      tell(`Search failed: ${error.message || error}`);
      const again = el("button", "lx-btn ghost", "Try again");
      again.type = "button";
      again.addEventListener("click", watchEnd);
      more.append(again);
    }
  }

  const clear = () => {
    search = null;
    results.hidden = true;
    hero.hidden = rows.hidden = false;
    list.replaceChildren();
    tell("");
    input.value = "";
    input.focus();
  };
  $(".lx-clear").addEventListener("click", clear);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const place = placeFromInput(input.value);
    if (place) return play(place);
    const query = input.value.trim();
    if (!query) return clear();
    search = { query, sessionId: crypto.randomUUID(), token: "", seen: new Set(), stale: 0, popular: false, busy: false };
    results.hidden = false;
    hero.hidden = rows.hidden = true;
    $("#lx-results-title").textContent = `Results for “${query}”`;
    list.replaceChildren();
    scrollTo(0, 0);
    nextPage();
  });

  // Who's signed in, in place of the Sign in buttons.
  const signIns = launcher.querySelectorAll("[data-signin]");
  function showUser() {
    const user = savedUser();
    const link = $(".lx-user");
    signIns.forEach((button) => (button.hidden = Boolean(user)));
    $(".lx-first").hidden = Boolean(user);
    link.hidden = !user;
    if (!user) return;
    const face = $(".lx-face");
    face.textContent = [...user.displayName][0];
    if (user.picture) {
      const image = el("img");
      image.alt = "";
      image.onerror = () => image.remove();
      image.src = user.picture;
      face.append(image);
    }
    link.querySelector("b").textContent = user.displayName;
    link.querySelector("small").textContent = user.name && `@${user.name}`;
    link.title = `Signed in to Roblox as ${user.name || user.displayName}. Sign out in Settings.`;
  }
  // Uses a session already here (or from the Browser tab) before asking for one.
  async function account(find) {
    signIns.forEach((button) => (button.disabled = true));
    try {
      const user = await find();
      showUser();
      note.textContent = "";
      if (user) loadPicture(user).then(showUser, () => {});
    } catch (error) {
      note.textContent = `Couldn't reach Roblox: ${error.message || error}`;
    }
    signIns.forEach((button) => (button.disabled = false));
  }
  signIns.forEach((button) =>
    button.addEventListener("click", () => {
      note.textContent = "Checking your Roblox session…";
      account(ensureSession);
    }),
  );
  // Signed in or out in another tab.
  addEventListener("storage", (event) => (event.key === null || event.key.startsWith("blox.")) && showUser());
  showUser();
  const checked = account(checkSession);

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
  await transport();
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
