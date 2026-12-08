// Live check of the reading column in real light and dark mode.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<p>/threads/<t>",   // a thread whose timeline has text
//     modes: ["light", "dark"],            // optional
//     timeoutMs: 20000,                    // optional
//   };
//
// The mode is switched with Chromium's prefers-color-scheme emulation, so it
// applies to this page only and BB must be following the system mode (a fresh
// browser profile does). The script fails if the app does not switch.
//
// For each mode, in the thread:
//   - savedGlass: the column's alpha must match the CSS formula
//     (1 - 0.45 * glass) for the saved `glass`.
//   - glassZero: with a page-only `--gnx-bg-glass: 0`, the column and the sticky
//     footer column must equal the theme's `--background` exactly, and text
//     contrast on the column must equal the theme's own `--foreground` on
//     `--background` ratio, at least 4.5:1.
// Saved settings are never written; the emulation and the inline override are
// removed in `finally`. Returns { probe, pass, failures, results }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string") throw new Error("Prefix the script with const PARAMS = { path: <thread route> };");
const PATH = PARAMS.path;
const MODES = PARAMS.modes ?? ["light", "dark"];
const TIMEOUT_MS = PARAMS.timeoutMs ?? 20000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

function measure() {
  return page.evaluate(({ panelCss, columnCss, footerCss, textCss }) => {
    const rgba = (color) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.fillStyle = "#000";
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data);
    };
    const luminance = ([r, g, b]) => {
      const channel = (v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
    };
    const ratio = (a, b) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    const themeColor = (variable, property) => {
      const probe = document.createElement("div");
      probe.style.setProperty(property, `var(${variable})`);
      document.body.append(probe);
      const value = rgba(getComputedStyle(probe).getPropertyValue(property));
      probe.remove();
      return value;
    };
    const background = themeColor("--background", "background-color");
    const foreground = themeColor("--foreground", "color");
    const panel = document.querySelector(panelCss);
    const column = panel?.querySelector(columnCss);
    const footer = panel?.querySelector(footerCss);
    const text = panel?.querySelector(textCss);
    const columnColor = column ? rgba(getComputedStyle(column).backgroundColor) : null;
    const footerColor = footer ? rgba(getComputedStyle(footer).backgroundColor) : null;
    const textColor = text ? rgba(getComputedStyle(text).color) : null;
    const same = (c) => !!c && c[3] === 255 && c.slice(0, 3).join() === background.slice(0, 3).join();
    return {
      dark: document.documentElement.classList.contains("dark"),
      layer: !!document.querySelector(".gnx-bg-layer"),
      themeBackground: background.slice(0, 3),
      columnAlpha: columnColor ? columnColor[3] : null,
      columnIsThemeBackground: same(columnColor),
      footerIsThemeBackground: same(footerColor),
      contrast: textColor && columnColor ? ratio(textColor, columnColor) : null,
      themeContrast: ratio(foreground, background),
    };
  }, { panelCss: BB.timelinePanel.css, columnCss: BB.readingColumn.css, footerCss: BB.footerColumn.css, textCss: BB.markdownParagraph.css });
}

const results = [];
let saved = null;
try {
  await page.goto(BASE + PATH);
  await page.waitForSelector(`${BB.timelinePanel.css} ${BB.markdownParagraph.css}`, { timeout: TIMEOUT_MS });
  saved = await page.evaluate(async () => {
    const response = await fetch("/api/v1/plugins/genui-next/rpc/background.get", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    const body = await response.json();
    return body.ok ? body.result.settings : null;
  });
  expect("saved settings readable", saved !== null, "settings", saved);

  for (const mode of MODES) {
    await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: mode }]);
    const switched = await page
      .waitForFunction((dark) => document.documentElement.classList.contains("dark") === dark, { timeout: 5000 }, mode === "dark")
      .then(() => true, () => false);
    expect(`${mode}: the app follows the system mode`, switched, mode, switched ? mode : "unchanged");
    await page.waitForSelector(".gnx-bg-layer", { timeout: TIMEOUT_MS }).catch(() => {});
    await sleep(600);

    const atSaved = await measure();
    const expectedAlpha = saved ? Math.round(255 * (1 - 0.45 * saved.glass)) : null;
    await page.evaluate(() =>
      document.querySelectorAll("[data-gnx-bg-host]").forEach((el) => el.style.setProperty("--gnx-bg-glass", "0")),
    );
    await sleep(400);
    const atZero = await measure();
    await page.evaluate(() =>
      document.querySelectorAll("[data-gnx-bg-host]").forEach((el) => el.style.removeProperty("--gnx-bg-glass")),
    );
    const result = {
      mode,
      dark: atSaved.dark,
      savedGlass: { glass: saved?.glass ?? null, columnAlpha: atSaved.columnAlpha, expectedAlpha },
      glassZero: {
        layer: atZero.layer,
        columnIsThemeBackground: atZero.columnIsThemeBackground,
        footerIsThemeBackground: atZero.footerIsThemeBackground,
        contrast: atZero.contrast,
        themeContrast: atZero.themeContrast,
      },
    };
    results.push(result);
    expect(`${mode}: background layer present`, atZero.layer, true, atZero.layer);
    expect(`${mode}: column alpha matches 1 - 0.45 * glass`, expectedAlpha !== null && atSaved.columnAlpha !== null && Math.abs(atSaved.columnAlpha - expectedAlpha) <= 1, expectedAlpha, atSaved.columnAlpha);
    expect(`${mode}: glass 0 column is --background`, atZero.columnIsThemeBackground, true, false);
    expect(`${mode}: glass 0 footer column is --background`, atZero.footerIsThemeBackground, true, false);
    expect(`${mode}: text contrast equals the theme's`, atZero.contrast !== null && Math.abs(atZero.contrast - atZero.themeContrast) <= 0.02, atZero.themeContrast, atZero.contrast);
    expect(`${mode}: text contrast at least 4.5`, atZero.contrast !== null && atZero.contrast >= 4.5, ">= 4.5", atZero.contrast);
  }
} finally {
  await page.evaluate(() =>
    document.querySelectorAll("[data-gnx-bg-host]").forEach((el) => el.style.removeProperty("--gnx-bg-glass")),
  ).catch(() => {});
  await page.emulateMediaFeatures([]).catch(() => {});
}

JSON.stringify({ probe: "columns", path: PATH, pass: failures.length === 0, failures, results }, null, 1);
