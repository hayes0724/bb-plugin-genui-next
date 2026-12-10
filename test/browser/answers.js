// Live check of Button answers, for the live runner on a disposable BB
// instance (the runner passes `browser`, BASE and PARAMS). The steps run in
// order on one page.
//
// Inputs (prefix the script with them):
//   const BASE = "<BB server URL>";
//   const PARAMS = {
//     path: "/projects/<p>/threads/<t>",  // a thread whose reply holds the question below
//     step: "stage" | "edit" | "focus" | "send" | "reload",
//     timeoutMs: 25000,                    // how long to wait for the card or a state, optional
//     mode: "light" | "dark",              // the colour scheme, emulated; optional, light
//   };
//
// The reply holds one fence:
//
//   root = CoreCardV1("Deploy now?", [CoreStackV1([yes, no], "horizontal")])
//   yes = InteractiveButtonV1("Deploy", "Yes, deploy it")
//   no = InteractiveButtonV1("Wait")
//
// - stage: types text into the thread's message box, adds a mention, clicks
//   Deploy. The mention is another thread of the run, read from BB's sidebar:
//   "@" and its title's leading word (BB searches only once there is text
//   after "@"), then that thread's row in BB's menu (by its title: BB 0.51's
//   rows have no option role), picked with the mouse. With no such
//   thread, or no option for it within MENTION_WAIT_MS, the step fails. The draft
//   must hold the text, the mention and, after a blank line, the answer. The
//   button is pressed and
//   the status says so. Nothing is requested from the click until 1.5 s
//   after it, other than the daemon's status poll.
// - edit: types a line after the answer, then switches to Wait and withdraws
//   it, then picks Deploy again. The person's lines stay each time.
// - focus: puts keyboard focus on Wait, for the focus ring screenshot.
// - send: schedules the draft with BB's own Send later (a day ahead, so no
//   provider turn starts). The draft clears; only then does the card fold:
//   both buttons disabled, and the status line gives one summary,
//   "Submitted answer · Yes, deploy it", at full opacity.
// - reload: the card is still folded after a reload, and the summary is
//   back outside any live region, so nothing is announced.
//
// The probe never presses Enter: in a message box, Enter sends.
//
// Returns { probe, step, path, pass, failures: [{ check, expected, actual }], seen, requests }.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
if (typeof PARAMS !== "object" || PARAMS === null || typeof PARAMS.path !== "string" || typeof PARAMS.step !== "string") {
  throw new Error("Prefix the script with const PARAMS = { path, step };");
}
const PATH = PARAMS.path;
const STEP = PARAMS.step;
const MODE = PARAMS.mode ?? "light";
if (MODE !== "light" && MODE !== "dark") throw new Error(`mode must be light or dark, not ${MODE}`);
const TIMEOUT_MS = PARAMS.timeoutMs ?? 25000;
const QUIET_MS = 1500;
// BB's "@" list: its search waits 120 ms after the last key, then asks the server.
const MENTION_WAIT_MS = 5000;
const TYPED = "Before I decide:";
const ANSWER = "Yes, deploy it";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");
const failures = [];
const expect = (check, ok, expected, actual) => {
  if (!ok) failures.push({ check, expected, actual });
  return ok;
};

const origin = new URL(BASE).origin;
const kindOf = (url) => {
  if (url.startsWith("data:")) return "data";
  if (url.startsWith("blob:")) return "blob";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "other";
  }
  if (parsed.origin === origin) return "server";
  if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return parsed.pathname === "/status" ? "daemon-status" : "daemon";
  return "other";
};
const requests = [];
const onRequest = (request) => requests.push({ at: Date.now(), url: request.url(), type: request.resourceType() });

const EDITOR = BB.composerEditor.css;

/** What the page shows of the card and the message box. Runs in the page: self-contained. */
const report = (editorCss) => {
  const editor = document.querySelector(editorCss);
  const buttons = [...document.querySelectorAll('[data-gnx-fence-view="interactive.button"]')].map((b) => ({
    label: b.textContent?.trim() ?? "",
    text: b.textContent,
    pressed: b.getAttribute("aria-pressed"),
    disabled: b.disabled,
    state: b.getAttribute("data-gnx-answer-state"),
    describedBy: b.getAttribute("aria-describedby"),
    focused: document.activeElement === b,
    focusVisible: b.matches(":focus-visible"),
  }));
  const statusEl = document.querySelector("[data-gnx-answer-status]");
  const summaryEl = document.querySelector("[data-gnx-answer-summary]");
  // The opacity a line is drawn with: its own times every ancestor's.
  const opacityOf = (el) => {
    let o = 1;
    for (let n = el; n !== null; n = n.parentElement) o *= Number(getComputedStyle(n).opacity);
    return o;
  };
  const look = (el) => (el === null ? null : { text: el.textContent, color: getComputedStyle(el).color, opacity: opacityOf(el), live: el.closest("[role=status], [aria-live]") !== null });
  return {
    buttons,
    status: statusEl?.textContent ?? null,
    statusId: statusEl?.id ?? null,
    statusLive: statusEl?.getAttribute("aria-live") ?? null,
    statusLook: look(statusEl),
    summary: look(summaryEl),
    dark: document.documentElement.classList.contains("dark"),
    offer: document.querySelector("[data-gnx-answer-offer]") !== null,
    draft: editor === null ? null : editor.innerText.replace(/ /g, " ").replace(/\n+$/, ""),
    pills: editor === null ? 0 : editor.querySelectorAll('[contenteditable="false"]').length,
  };
};
const seen = () => page.evaluate(report, EDITOR);
const button = (label) => seen().then((s) => s.buttons.find((b) => b.label === label));

async function until(what, test) {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const now = await seen();
    if (test(now)) return now;
    if (Date.now() > deadline) {
      failures.push({ check: `waited for ${what}`, expected: true, actual: now });
      return now;
    }
    await sleep(200);
  }
}

/** Clicks the fence button with this label, with the mouse. */
async function pick(label) {
  const handles = await page.$$('[data-gnx-fence-view="interactive.button"]');
  for (const handle of handles) {
    const text = await handle.evaluate((b) => b.textContent?.trim() ?? "");
    if (text === label) {
      await handle.click();
      return true;
    }
  }
  failures.push({ check: `found the ${label} button`, expected: true, actual: false });
  return false;
}

/** Puts the caret at the end of the message box. */
async function caretAtEnd() {
  await page.click(EDITOR);
  await page.evaluate((selector) => {
    const editor = document.querySelector(selector);
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }, EDITOR);
}

/**
 * The thread to mention: the first sidebar thread other than the answer's own, with its title and the
 * query to type after "@", its title's leading word, so BB's "@" list has text to search (it searches
 * nothing for a bare "@"); null when there is none. A word, because a space ends BB's query.
 */
function mentionTarget(threads, current) {
  for (const { id, title } of threads) {
    if (id === current) continue;
    const query = /^[\p{L}\p{N}]+/u.exec(title.trim())?.[0] ?? "";
    if (query !== "") return { id, title: title.trim(), query };
  }
  return null;
}

/** BB's message box, its anchor holding the "@" menu, and a banner card: passed into the page (bb-dom.js). */
const MENTION_DOM = { composer: BB.composer.css, anchor: BB.composerAnchor.css, banner: BB.banner.css };

/**
 * In the page (self-contained): marks BB's "@" row for a thread title with data-gnx-probe-mention and returns
 * true, or false while there is none. BB 0.51's message box holds its banner stack, then the anchor
 * ([data-follow-up-composer-anchor]) with the "@" menu and the editor. The row is the outermost element in
 * the anchor (the message box without its banners when there is none), outside the editor and so its chips,
 * whose whole text is the title: the rows are an icon and the title, with no option role.
 */
function markMentionRow({ title, dom }) {
  const composer = document.querySelector(dom.composer);
  if (composer === null) return false;
  const root = composer.querySelector(dom.anchor) ?? composer;
  for (const old of composer.querySelectorAll("[data-gnx-probe-mention]")) old.removeAttribute("data-gnx-probe-mention");
  const hits = [...root.querySelectorAll("*")].filter(
    (el) =>
      el.closest('[contenteditable="true"]') === null &&
      el.closest(dom.banner) === null &&
      el.querySelector(dom.banner) === null &&
      (el.textContent ?? "").trim() === title,
  );
  const row = hits.find((el) => !hits.some((other) => other !== el && other.contains(el)));
  if (row === undefined) return false;
  row.setAttribute("data-gnx-probe-mention", "");
  return true;
}

/** Requests from `since` on, other than the daemon's status poll. */
const requestsSince = (since) =>
  requests.filter((r) => r.at >= since && kindOf(r.url) !== "daemon-status").map((r) => ({ url: r.url, type: r.type, kind: kindOf(r.url), atMs: r.at - since }));

const extra = {};
let quiet = [];
page.on("request", onRequest);
// The scheme is emulated before the step, and again after a navigation, which does not reset it.
const inMode = async () => {
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: MODE }]);
  const switched = await page
    .waitForFunction((dark) => document.documentElement.classList.contains("dark") === dark, { timeout: 5000 }, MODE === "dark")
    .then(() => true, () => false);
  expect(`the page is in ${MODE} mode`, switched, MODE, switched ? MODE : "not switched");
};
try {
  if (STEP === "stage") {
    await page.goto(`${origin}${PATH}`, { waitUntil: "networkidle2" });
    await inMode();
    await until("the card's buttons", (s) => s.buttons.length === 2 && s.buttons.every((b) => !b.disabled));
    await caretAtEnd();
    await page.keyboard.type(TYPED, { delay: 20 });
    // A mention: another thread of the run, by its title's leading word, picked with the mouse from BB's list.
    const current = PATH.split("/").pop();
    // BB's sidebar row: the link (data-sidebar-thread-id) is an empty overlay; the title is the row's
    // .bb-thread-title, which carries it whole as its `title`.
    const threads = await page.evaluate(
      ({ row, attr, title }) =>
        [...document.querySelectorAll(row)].map((a) => {
          const span = a.parentElement?.querySelector(title) ?? null;
          return { id: a.getAttribute(attr), title: (span?.getAttribute("title") || span?.textContent || "").trim() };
        }),
      { row: BB.sidebarRow.css, attr: BB.sidebarRow.attr, title: BB.sidebarTitle.css },
    );
    const target = mentionTarget(threads, current);
    extra.mentionQuery = target?.query ?? null;
    extra.mentionTitle = target?.title ?? null;
    let option = null;
    if (expect("another thread of the run to mention, by its title", target !== null, "a sidebar thread other than the answer's", threads)) {
      const { query, title } = target;
      await page.keyboard.type(` @${query}`, { delay: 20 });
      // The thread's own row (the list also offers projects, files and folders). BB 0.51's "@" menu sits in
      // the message box above the editor, and its rows carry no option role: the row is the outermost
      // element there, outside the editor (and so outside its chips), whose text is the title.
      const marked = await page.waitForFunction(markMentionRow, { timeout: MENTION_WAIT_MS }, { title, dom: MENTION_DOM }).then(() => true, () => false);
      if (marked) option = (await page.$$("[data-gnx-probe-mention]"))[0] ?? null;
      const options =
        option === null
          ? await page.evaluate((dom) => {
              // The menu's text: the anchor without the editor (banners sit outside the anchor).
              const composer = document.querySelector(dom.composer);
              const root = composer?.querySelector(dom.anchor) ?? null;
              if (root === null) return null;
              const copy = root.cloneNode(true);
              for (const editor of copy.querySelectorAll('[contenteditable="true"]')) editor.remove();
              return copy.textContent.trim();
            }, MENTION_DOM)
          : null;
      if (expect(`BB's @ list offers the thread "${title}" for "@${query}"`, option !== null, `its option within ${MENTION_WAIT_MS} ms`, options)) {
        extra.mentionOption = await option.evaluate((o) => o.textContent);
        await option.click();
        await sleep(300);
      } else {
        // " @" and the query, typed back out: the rest of the step still runs on the person's text.
        for (let i = 0; i < query.length + 2; i += 1) await page.keyboard.press("Backspace");
      }
    }
    const before = await seen();
    extra.before = before;
    const clickedAt = Date.now();
    await pick("Deploy");
    await sleep(QUIET_MS);
    quiet = requestsSince(clickedAt);
    const after = await seen();
    extra.after = after;
    expect("the draft keeps the typed text first", after.draft?.startsWith(TYPED), TYPED, after.draft);
    expect("the answer goes after a blank line at the end", after.draft?.endsWith(`\n\n${ANSWER}`) || after.draft?.endsWith(`\n${ANSWER}`), ANSWER, after.draft);
    if (option !== null) expect("the mention is still in the draft", after.pills === before.pills && before.pills > 0, before.pills, after.pills);
    const deploy = after.buttons.find((b) => b.label === "Deploy");
    expect("Deploy is pressed", deploy?.pressed === "true", "true", deploy?.pressed);
    expect("the status line says the answer was added", after.status === "Added to your message", "Added to your message", after.status);
    expect("the buttons point at the status line", after.buttons.every((b) => b.describedBy === after.statusId) && after.statusLive === "polite", after.statusId, after.buttons.map((b) => b.describedBy));
    expect("no request after the click other than the daemon's status poll", quiet.length === 0, [], quiet);
  } else if (STEP === "edit") {
    await inMode();
    await caretAtEnd();
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type("thanks", { delay: 20 });
    const typed = await seen();
    extra.typed = typed;
    const clickedAt = Date.now();
    await pick("Wait");
    await sleep(500);
    const switched = await seen();
    extra.switched = switched;
    expect("a switch replaces the answer and keeps the line after it", /\nWait\nthanks$/.test(switched.draft ?? "") && !switched.draft.includes(ANSWER), "…\\nWait\\nthanks", switched.draft);
    expect("Wait is pressed and Deploy is not", switched.buttons.map((b) => b.pressed).join(",") === "false,true", "false,true", switched.buttons.map((b) => b.pressed));
    await pick("Wait");
    await sleep(500);
    const withdrawn = await seen();
    extra.withdrawn = withdrawn;
    expect("a withdrawal removes the answer and keeps the person's lines", !(withdrawn.draft ?? "").includes("Wait") && (withdrawn.draft ?? "").startsWith(TYPED) && (withdrawn.draft ?? "").endsWith("thanks"), `${TYPED} … thanks`, withdrawn.draft);
    expect("the status line says the answer was removed", withdrawn.status === "Removed from your message", "Removed from your message", withdrawn.status);
    await pick("Deploy");
    await sleep(QUIET_MS);
    quiet = requestsSince(clickedAt);
    const again = await seen();
    extra.again = again;
    expect("the answer is staged again at the end", (again.draft ?? "").endsWith(ANSWER) && (again.draft ?? "").includes("thanks"), `… thanks … ${ANSWER}`, again.draft);
    expect("no request from the picks other than the daemon's status poll", quiet.length === 0, [], quiet);
  } else if (STEP === "focus") {
    await inMode();
    const handles = await page.$$('[data-gnx-fence-view="interactive.button"]');
    await handles[0].focus();
    await page.keyboard.press("Tab");
    const now = await seen();
    extra.focus = now.buttons.map((b) => ({ label: b.label, focused: b.focused, focusVisible: b.focusVisible }));
    expect("Wait has keyboard focus, shown", now.buttons[1]?.focused === true && now.buttons[1]?.focusVisible === true, true, extra.focus);
  } else if (STEP === "send") {
    await inMode();
    const before = await seen();
    extra.before = before;
    expect("the card is not folded before the send", before.buttons.every((b) => !b.disabled), false, before.buttons.map((b) => b.disabled));
    // BB's own send menu: a menu trigger in the message box whose items include Send later.
    const triggers = await page.$$eval(BB.composerMenuButton.css, (buttons) => buttons.map((b, i) => ({ i, label: b.getAttribute("aria-label"), text: b.textContent?.trim() ?? "" })));
    extra.triggers = triggers;
    let opened = false;
    for (const trigger of triggers) {
      const handles = await page.$$(BB.composerMenuButton.css);
      await handles[trigger.i].click();
      const item = await page.waitForSelector('[role="menuitem"]', { timeout: 1500 }).catch(() => null);
      const items = item === null ? [] : await page.$$eval('[role="menuitem"]', (all) => all.map((m) => m.textContent?.trim() ?? ""));
      if (items.some((t) => t.startsWith(BB.sendLaterItem.text))) {
        extra.sendMenu = { trigger, items };
        const handles2 = await page.$$('[role="menuitem"]');
        for (const h of handles2) if ((await h.evaluate((m) => m.textContent?.trim() ?? "")).startsWith(BB.sendLaterItem.text)) await h.click();
        opened = true;
        break;
      }
      await page.keyboard.press("Escape");
      await sleep(200);
    }
    if (expect("found BB's Send later in the message box's send menu", opened, true, triggers)) {
      const dialog = await page.waitForSelector('[role="dialog"]', { timeout: 5000 }).catch(() => null);
      if (expect("the Send later dialog opened", dialog !== null, true, false)) {
        const clickText = async (selector, text) => {
          for (const h of await page.$$(selector)) {
            if ((await h.evaluate((el) => el.textContent?.trim() ?? "")).startsWith(text)) {
              await h.click();
              return true;
            }
          }
          return false;
        };
        extra.choseTomorrow = await clickText('[role="dialog"] [role="radio"], [role="dialog"] button, [role="dialog"] label', "Tomorrow morning");
        await sleep(300);
        const scheduled = await clickText('[role="dialog"] button[type="submit"]', "Schedule send");
        expect("scheduled the send", scheduled, true, scheduled);
        const folded = await until("the card to fold", (s) => s.buttons.length === 2 && s.buttons.every((b) => b.disabled));
        extra.folded = folded;
        expect("the draft cleared", (folded.draft ?? "").trim() === "", "", folded.draft);
        const deploy = folded.buttons.find((b) => b.label === "Deploy");
        expect("Deploy is the submitted one", deploy?.state === "sent" && deploy.label === "Deploy", "sent", deploy);
        expect("the status line gives the summary", folded.status === `Submitted answer · ${ANSWER}`, `Submitted answer · ${ANSWER}`, folded.status);
        expect("the summary is drawn at full opacity", folded.statusLook?.opacity === 1, 1, folded.statusLook);
        expect("there is one summary", folded.summary === null, null, folded.summary);
      }
    }
  } else if (STEP === "reload") {
    await page.reload({ waitUntil: "networkidle2" });
    await inMode();
    const now = await until("the card's buttons", (s) => s.buttons.length === 2);
    await sleep(1000);
    const settled = await seen();
    extra.settled = settled;
    const deploy = settled.buttons.find((b) => b.label === "Deploy");
    expect("the card is still folded after a reload", settled.buttons.every((b) => b.disabled) && deploy?.state === "sent", true, settled.buttons);
    expect("the message box is still empty", (settled.draft ?? "").trim() === "", "", settled.draft);
    expect("the summary is back", settled.summary?.text === `Submitted answer · ${ANSWER}`, `Submitted answer · ${ANSWER}`, settled.summary);
    expect("the summary is outside any live region", settled.summary?.live === false, false, settled.summary);
    expect("the summary is drawn at full opacity", settled.summary?.opacity === 1, 1, settled.summary);
    expect("the status line is empty after a reload", settled.status === "", "", settled.status);
    void now;
  } else {
    throw new Error(`unknown step ${STEP}`);
  }
} finally {
  page.off("request", onRequest);
}

JSON.stringify({ probe: "answers", step: STEP, mode: MODE, path: PATH, pass: failures.length === 0, failures, seen: extra, requests: { quiet } }, null, 1);
