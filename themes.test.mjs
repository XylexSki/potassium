// Every theme in index.html has to be readable: WCAG contrast of the colours that end up on each other.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("index.html", import.meta.url), "utf8");
const window = {};
vm.runInNewContext(html.slice(html.indexOf("window.__THEMES="), html.indexOf("window.__setTheme=")), { window });
const themes = Object.values(window.__THEMES).flat();

const luminance = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
};

test("theme names don't clash", () => {
  assert.equal(new Set(themes.map(window.__themeId)).size, themes.length);
});

test("every theme is readable", () => {
  const bad = [];
  for (const theme of themes) {
    if (!theme.includes(",")) continue; // the originals, in the style sheet
    const css = window.__themeCss(theme);
    const v = Object.fromEntries(css.split(";").map((d) => [d.slice(0, d.indexOf(":")), d.slice(d.indexOf(":") + 1)]));
    for (const name of ["--bg", "--panel", "--panel2", "--line", "--text", "--muted", "--accent", "--accent-ink", "--code1", "--code2", "--code3"]) assert.match(v[name] ?? "", /^#[0-9a-f]{6}$/, `${theme}: ${name}`);
    const end = /,(#[0-9a-f]{6})\)$/.exec(v["--bg-grad"])?.[1];
    const need = (ink, on, least) => {
      const got = contrast(v[ink], v[on] ?? on);
      if (got < least) bad.push(`${theme.split(",")[0]}: ${ink} on ${on} is ${got.toFixed(2)}, needs ${least}`);
    };
    for (const on of ["--bg", "--panel", "--panel2", ...(end ? [end] : [])]) {
      need("--text", on, 7);
      need("--muted", on, on === "--panel2" || on === end ? 3.5 : 4.5);
      need("--accent", on, 3);
    }
    need("--accent-ink", "--accent", 4.5);
    for (const code of ["--code1", "--code3"]) need(code, "--panel", 3);
  }
  assert.deepEqual(bad, []);
});
