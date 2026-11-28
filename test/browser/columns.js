// Live check of the reading column in real light and dark mode, for
// `bb browser-automation`. It uses the Theme Preview plugin's own mode control to
// switch the app's mode, so the result reflects the app's real theme variables and
// not a hand-toggled class.
//
//   bb browser-automation run <session> --timeout 110s --json \
//     --script "const THREAD_ID = 'thr_…'; $(cat test/browser/columns.js)"
//
// THREAD_ID is any thread of the running BB; it only has to render a timeline.
//
// For each mode it reports, in the thread:
//   - savedGlass: the user's saved `glass`, and whether the column's alpha matches
//     the CSS formula (1 - 0.45 * glass), so a tuned setting is judged on its own
//     terms.
//   - glassZero: the page-only override of `--gnx-bg-glass: 0`. The column and
//     the sticky footer column must then equal the theme's `--background` exactly,
//     so text contrast is the same as stock BB.
//   - contrast: text on that opaque column, next to the number Theme Preview
//     measures for `--foreground`. The two must agree.
//
// `videoPlaying` is informational. In a brand-new session the first tab is hidden
// and unfocused, so the video is correctly paused there; nothing here depends on it.
// The override is an inline style on the page; saved settings are never written.
// The app's mode is restored at the end. Everything it measures is in headless
// Chromium with the clip playing; judging legibility over a particular video at
// glass above zero still needs eyes.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const ORIGIN = BASE;
if (typeof THREAD_ID !== "string") throw new Error("Prefix the script with: const THREAD_ID = 'thr_…';");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");

async function clickByLabel(pattern) {
  return page.evaluate((source) => {
    const re = new RegExp(source, "i");
    const el = Array.from(document.querySelectorAll("button,[role=button],[role=radio]")).find((node) =>
      re.test((node.getAttribute("aria-label") || node.title || node.textContent || "").trim()),
    );
    if (!el) return false;
    el.click();
    return true;
  }, pattern);
}

async function themePreviewInkRatio() {
  return page.evaluate(async () => {
    const toggle = Array.from(document.querySelectorAll("button[aria-expanded]")).find((node) =>
      /Style sheet/i.test(node.textContent || ""),
    );
    if (toggle && toggle.getAttribute("aria-expanded") === "false") toggle.click();
    await new Promise((resolve) => setTimeout(resolve, 800));
    // "foreground" must not match "muted-foreground" or "sidebar-foreground".
    const match = /(?<![-\w])foreground\s+#[0-9a-f]{6}\s+([\d.]+):1/i.exec(document.body.innerText);
    return match ? Number(match[1]) : null;
  });
}

// Load the app first: the mode and the saved settings are read from a real page.
await page.goto(`${ORIGIN}/`, { waitUntil: "networkidle2" });
await sleep(1500);
const originalDark = await page.evaluate(() => document.documentElement.classList.contains("dark"));
const saved = await page.evaluate(async () => {
  const response = await fetch("/api/v1/plugins/genui-next/rpc/background.get", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
  });
  const body = await response.json();
  return body.ok ? body.result.settings : null;
});

function measure(label) {
  return page.evaluate((label) => {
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
    const probe = document.createElement("div");
    probe.style.background = "var(--background)";
    document.body.append(probe);
    const theme = rgba(getComputedStyle(probe).backgroundColor);
    probe.remove();
    const panel = document.querySelector('[id="thread-detail-timeline-panel"]');
    const column = panel?.querySelector(".thread-scrollbar > div > .mx-auto");
    const footer = panel?.querySelector("[data-scroll-footer] > .bg-background > .mx-auto");
    const text = panel?.querySelector("[data-markdown-preview] p");
    const video = document.querySelector(".gnx-bg-layer video");
    const columnColor = column ? rgba(getComputedStyle(column).backgroundColor) : null;
    const footerColor = footer ? rgba(getComputedStyle(footer).backgroundColor) : null;
    const textColor = text ? rgba(getComputedStyle(text).color) : null;
    const same = (c) => !!c && c[3] === 255 && c.slice(0, 3).join() === theme.slice(0, 3).join();
    return {
      label,
      dark: document.documentElement.classList.contains("dark"),
      layer: !!document.querySelector(".gnx-bg-layer"),
      videoPlaying: video ? !video.paused : null,
      themeBackground: theme.slice(0, 3),
      columnAlpha: columnColor ? columnColor[3] : null,
      columnIsThemeBackground: same(columnColor),
      footerIsThemeBackground: same(footerColor),
      contrast: textColor && columnColor ? ratio(textColor, columnColor) : null,
    };
  }, label);
}

const results = [];
for (const mode of ["Light mode", "Dark mode"]) {
  await page.goto(`${ORIGIN}/plugins/theme-preview/preview`, { waitUntil: "networkidle2" });
  await sleep(1200);
  if (!(await clickByLabel(`^${mode}$`))) throw new Error(`Theme Preview has no "${mode}" control`);
  await sleep(600);
  const previewRatio = await themePreviewInkRatio();
  await page.goto(`${ORIGIN}/threads/${THREAD_ID}`, { waitUntil: "networkidle2" });
  await sleep(3500);

  const atSaved = await measure("saved glass");
  const expectedAlpha = saved ? Math.round(255 * (1 - 0.45 * saved.glass)) : null;
  await page.evaluate(() =>
    document.querySelectorAll("[data-gnx-bg-host]").forEach((el) => el.style.setProperty("--gnx-bg-glass", "0")),
  );
  await sleep(400);
  const atZero = await measure("glass 0");
  results.push({
    mode,
    savedGlass: {
      glass: saved?.glass ?? null,
      columnAlpha: atSaved.columnAlpha,
      expectedAlpha,
      matchesFormula: expectedAlpha !== null && Math.abs(atSaved.columnAlpha - expectedAlpha) <= 1,
    },
    glassZero: {
      layer: atZero.layer,
      videoPlaying: atZero.videoPlaying,
      columnIsThemeBackground: atZero.columnIsThemeBackground,
      footerIsThemeBackground: atZero.footerIsThemeBackground,
      contrast: atZero.contrast,
      themePreviewContrast: previewRatio,
      contrastAgrees: previewRatio !== null && atZero.contrast !== null && Math.abs(previewRatio - atZero.contrast) <= 0.02,
      aboveBodyFloor: atZero.contrast !== null && atZero.contrast >= 4.5,
    },
  });
}

// Put the app back in the mode it was in.
await page.goto(`${ORIGIN}/plugins/theme-preview/preview`, { waitUntil: "networkidle2" });
await sleep(1000);
await clickByLabel(originalDark ? "^Dark mode$" : "^Light mode$");

const pass = results.every(
  (r) =>
    r.savedGlass.matchesFormula &&
    r.glassZero.layer &&
    r.glassZero.columnIsThemeBackground &&
    r.glassZero.footerIsThemeBackground &&
    r.glassZero.contrastAgrees &&
    r.glassZero.aboveBodyFloor,
);
console.log(JSON.stringify({ pass, results }, null, 2));
undefined;
