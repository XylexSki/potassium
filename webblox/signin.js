// Signing in to Roblox: one dialog for the launcher, joining a game, and the Roblox tab on
// Potassium's page (account.html).
import { checkSession, proxySession, savedSession, trySession } from "./backend.js";

const SESSION_PREFIX = "_|WARNING:-DO-NOT-SHARE-THIS.";

// Potassium: the email one-time code sign-in happens on Roblox's real sign-in page,
// opened in Potassium's Browser tab (a Scramjet proxy on this origin). Its cookie
// jar is shared with this page (proxySession), so this dialog watches for the
// sign-in and carries on by itself once Roblox accepts it.
const POTASSIUM_LOGIN = `/?browse=${encodeURIComponent("https://www.roblox.com/login")}#b`;

// Resolves to the user once signed in; null if closed.
export function askForSession(expired) {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "session";
    shade.innerHTML = `
      <form novalidate aria-labelledby="session-title">
        <h1 id="session-title"></h1>
        <div class="field"><label for="session-cookie">.ROBLOSECURITY cookie</label><span class="tag" id="session-tag">Recommended</span></div>
        <input id="session-cookie" type="password" autocomplete="off" spellcheck="false" placeholder="Paste it here" aria-describedby="session-tag session-hint session-error">
        <p class="hint" id="session-hint">It stays in this browser and is sent only to Roblox, encrypted end to end. Anyone who has it can use your account, so never share it.</p>
        <p class="error" id="session-error" role="alert"></p>
        <button type="submit">Sign in</button>
        <div class="or"><span>or</span></div>
        <button type="button" class="email secondary">Sign in with an email code</button>
        <p class="hint">Opens Roblox's sign-in page in a new Potassium tab. Enter your username, then choose <b>Email me a one-time code</b>. If Roblox's human check won't let you through, log in with another device there, or use the cookie.</p>
        <p class="waiting" role="status" hidden></p>
        <div class="actions">
          <button type="button" class="secondary back">Back</button>
        </div>
      </form>`;
    const form = shade.querySelector("form");
    const input = form.querySelector("input");
    const error = form.querySelector(".error");
    const waiting = form.querySelector(".waiting");
    const email = form.querySelector("button.email");
    const back = form.querySelector("button.back");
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
    back.addEventListener("click", () => finish(null));
    shade.addEventListener("keydown", (event) => event.key === "Escape" && finish(null));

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
      if (!value) return fail("Paste your .ROBLOSECURITY cookie, or use an email code below.");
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
    input.focus();
  });
}

// The signed-in user, asking for a sign-in when there's none here yet.
export async function ensureSession() {
  const expired = savedSession() !== null;
  return (await checkSession()) ?? askForSession(expired);
}
