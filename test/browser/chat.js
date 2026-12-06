// Live check of the chat restyle, for `bb browser-automation`.
//
//   bb browser-automation run <session> --timeout 110s --json \
//     --script "const THREAD_ID = 'thr_…'; $(cat test/browser/chat.js)"
//
//   bb browser-automation run <session> --timeout 110s --json \
//     --script "const TIMING = 1; const LABEL = 'chat on'; $(cat test/browser/chat.js)"
//
// Without TIMING, on THREAD_ID it reports:
//   - hooks: the count of each BB hook styles.ts and markers.ts rely on, so a BB
//     upgrade that renames one shows up as a zero.
//   - markers and root: the data-gnx-chat* markers and <html> attributes, and
//     codeOutsideMessages: code chips outside a message body (a file preview,
//     a plan-review card), which must be 0.
//   - surfaces: the reading column, the prompt bar and its empty hint (the
//     empty paragraph's ::before, its opacity composited), the merged banner card,
//     the last user message bubble and an approval card. For each, its colour
//     at the saved glass, whether it is opaque, and the worst-case body-text
//     contrast: the colour composited over pure white, ignoring blur. White
//     bounds any video frame, so this is the floor.
//   - teardown: every element carrying a data-gnx-chat* attribute and every
//     chat stylesheet. Run it after `bb genui-next chat disable` on the same
//     open page; both must be 0.
//
// With APPROVAL_SAMPLE = 1 it also puts a copy of BB's approval card markup in
// the banner stack (in this page only; nothing is sent to BB), waits a frame,
// then presses Tab from the card's first control and reports each focused
// control and its outline, and the card's text contrast.
//
// With TIMING = 1 it measures thread switches as the spec's slice 6 does: from
// a sidebar row click to the moment the target thread's last
// [data-timeline-row-id] is in the DOM, plus two animation frames, 5 switches
// each way between TIMING_A and TIMING_B. Pick threads with their own sidebar
// rows; a child thread button opens a popover instead of the thread.
// It measures whatever the chat setting currently is; run it once after
// `bb genui-next chat disable` and once after `enable`, and compare the medians.
// LABEL only tags the output. Both threads are visited once first, so the
// timing is warm.
//
// Run it in a visible page: a hidden page throttles animation frames. The
// output says whether the page was visible. Settings are never written.
if (typeof BASE !== "string" || !/^https?:\/\//.test(BASE)) throw new Error("Prefix the script with const BASE = <BB server URL>;");
const ORIGIN = BASE;
if (typeof PROJECT !== "string") throw new Error("Prefix the script with const PROJECT = <project id>;");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const page = await browser.getPage("main");

/**
 * Puts a copy of BB 0.51's approval card in the banner stack, Tabs through its
 * controls and removes it. Only this page's DOM changes; the buttons do nothing.
 */
async function approvalSample() {
  const added = await page.evaluate(() => {
    const stack = document.querySelector("[data-app-composer] > div.grid");
    if (!stack) return false;
    stack.insertAdjacentHTML(
      "beforeend",
      `<section aria-label="Approval needed" data-testid="approval-banner" data-gnx-probe class="@container mb-2 flex min-h-0 min-w-0 max-w-full flex-col overflow-hidden rounded-lg border border-border bg-surface-recessed text-xs text-muted-foreground">
        <div class="flex min-h-9 shrink-0 items-center gap-2 pl-3 pr-1.5 border-b border-border-hairline py-1.5">
          <button type="button" aria-expanded="true" aria-label="Approval needed" class="flex min-h-7 min-w-0 flex-1 items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"><span class="min-w-0 text-xs font-medium text-foreground whitespace-normal">Approval needed</span></button>
          <button type="button" aria-expanded="true" aria-label="Hide details" class="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">v</button>
        </div>
        <div class="min-h-0 overflow-y-auto px-3 pb-3 pt-2.5">
          <h3 class="min-w-0 text-xs font-medium text-foreground">Run npm test</h3>
          <div class="mt-2"><p class="text-xs text-muted-foreground">The agent wants to run a command in this workspace.</p></div>
          <div class="mt-3 flex flex-wrap items-center gap-2"><button type="button" class="mr-auto">Deny</button><button type="button">Allow for session</button><button type="button">Allow once</button></div>
        </div>
      </section>`,
    );
    return true;
  });
  if (!added) return null;
  await sleep(300);
  await page.evaluate(() => document.querySelector("[data-gnx-probe] button").focus());
  const steps = [];
  for (let index = 0; index < 5; index += 1) {
    if (index > 0) await page.keyboard.press("Tab");
    steps.push(
      await page.evaluate(() => {
        const element = document.activeElement;
        const style = getComputedStyle(element);
        return {
          inCard: element.closest("[data-gnx-probe]") !== null,
          label: element.getAttribute("aria-label") ?? element.textContent.trim(),
          outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
          ring: style.boxShadow,
        };
      }),
    );
  }
  const card = await page.evaluate(() => {
    const element = document.querySelector("[data-gnx-probe]");
    const style = getComputedStyle(element);
    return {
      marked: element.hasAttribute("data-gnx-chat-approval"),
      background: style.backgroundColor,
      boxShadow: style.boxShadow,
      marginBottom: style.marginBottom,
      text: getComputedStyle(element.querySelector("p")).color,
    };
  });
  await page.evaluate(() => document.querySelector("[data-gnx-probe]")?.remove());
  return { steps, card, keyboard: steps.every((step) => step.inCard) };
}

if (typeof TIMING === "undefined" || !TIMING) {
  if (typeof THREAD_ID !== "string") throw new Error("Prefix the script with: const THREAD_ID = 'thr_…';");
  await page.goto(`${ORIGIN}/projects/${PROJECT}/threads/${THREAD_ID}`, { waitUntil: "networkidle2" });
  await sleep(3500);
  const report = await page.evaluate(() => {
    const count = (selector) => document.querySelectorAll(selector).length;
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
    /** `color` over pure white: the worst case for light ink over any frame. */
    const overWhite = ([r, g, b, a]) => {
      const alpha = a / 255;
      return [r, g, b].map((v) => Math.round(v * alpha + 255 * (1 - alpha)));
    };
    const surface = (element, textSelector) => {
      if (!element) return null;
      const color = rgba(getComputedStyle(element).backgroundColor);
      const text = element.querySelector(textSelector) ?? element;
      const ink = rgba(getComputedStyle(text).color);
      const worst = overWhite(color);
      return {
        color,
        opaque: color[3] === 255,
        textContrast: ratio(ink, color[3] === 255 ? color : worst),
        worstCaseContrast: ratio(ink, worst),
      };
    };
    /**
     * The empty prompt's hint, which BB paints as the empty paragraph's
     * ::before: its colour with its opacity composited over the prompt box.
     */
    const promptHint = (box) => {
      const paragraph = box?.querySelector(".ProseMirror p.is-editor-empty:first-child");
      if (!paragraph) return null;
      const style = getComputedStyle(paragraph, "::before");
      const [r, g, b, a] = rgba(style.color);
      const alpha = (a / 255) * parseFloat(style.opacity);
      const card = rgba(getComputedStyle(box).backgroundColor);
      const backdrop = card[3] === 255 ? card : overWhite(card);
      const ink = [r, g, b].map((v, i) => Math.round(v * alpha + backdrop[i] * (1 - alpha)));
      return { content: style.content.slice(0, 40), color: style.color, opacity: style.opacity, contrast: ratio(ink, backdrop) };
    };
    const panel = document.querySelector('[id="thread-detail-timeline-panel"]');
    const markers = {};
    for (const name of ["code", "banners", "prompt", "approval", "user", "actions", "selection", "pending", "pending-below", "nested", "bundle", "unread-work", "streaming", "stop", "log"]) {
      markers[name] = count(`[data-gnx-chat-${name}]`);
    }
    const codeOutsideMessages = [...document.querySelectorAll("[data-gnx-chat-code]")].filter((element) => element.closest("[data-message-column]") === null).length;
    const root = Object.fromEntries(
      document.documentElement
        .getAttributeNames()
        .filter((name) => name.startsWith("data-gnx-chat"))
        .map((name) => [name, document.documentElement.getAttribute(name)]),
    );
    return {
      visible: document.visibilityState,
      root,
      hooks: {
        "[data-app-composer]": count("[data-app-composer]"),
        "form[data-promptbox]": count("form[data-promptbox]"),
        "[data-promptbox-submit-action]": count("[data-promptbox-submit-action]"),
        "[data-promptbox-action-row]": count("[data-promptbox-action-row]"),
        "[data-follow-up-composer]": count("[data-follow-up-composer]"),
        '[data-timeline-row-list="top-level"]': count('[data-timeline-row-list="top-level"]'),
        '[data-timeline-row-list="nested"]': count('[data-timeline-row-list="nested"]'),
        '[data-timeline-row-list="bundle"]': count('[data-timeline-row-list="bundle"]'),
        "[data-timeline-row-id]": count("[data-timeline-row-id]"),
        "[data-message-column]": count("[data-message-column]"),
        "[data-markdown-preview]": count("[data-markdown-preview]"),
        "[data-scroll-footer]": count("[data-scroll-footer]"),
        ".animate-shine": count(".animate-shine"),
        '[data-timeline-window-key^="divider:"]': count('[data-timeline-window-key^="divider:"]'),
        "[data-app-composer] > div.grid > section[aria-label]": count("[data-app-composer] > div.grid > section[aria-label]"),
        'section[data-testid="approval-banner"]': count('section[data-testid="approval-banner"]'),
        'section[data-testid="user-question-banner"]': count('section[data-testid="user-question-banner"]'),
        'section[data-testid="plan-review-banner"]': count('section[data-testid="plan-review-banner"]'),
        "[data-message-column] > .ml-auto > .items-end > .rounded-xl": count("[data-message-column] > .ml-auto > .items-end > .rounded-xl"),
        '[data-message-column] button[aria-label="Message actions"]': count('[data-message-column] button[aria-label="Message actions"]'),
        '[role="group"][aria-label="Selection actions"]': count('[role="group"][aria-label="Selection actions"]'),
      },
      teardown: {
        chatAttributes: [document.documentElement, ...document.querySelectorAll("*")].filter((element) =>
          element.getAttributeNames().some((name) => name.startsWith("data-gnx-chat")),
        ).length,
        chatStyles: count("style[data-gnx-chat-style]"),
      },
      markers,
      codeOutsideMessages,
      surfaces: {
        column: surface(panel?.querySelector(".thread-scrollbar > div > .mx-auto"), "[data-markdown-preview] p"),
        promptBar: surface(panel?.querySelector("[data-app-composer] form[data-promptbox]"), "[contenteditable], textarea"),
        promptHint: promptHint(panel?.querySelector("[data-app-composer] form[data-promptbox]")),
        bannerCard: surface(panel?.querySelector("[data-app-composer] > div.grid > section[aria-label]"), "span, p, button"),
        userBubble: surface(
          [...(panel?.querySelectorAll("[data-message-column] > .ml-auto > .items-end > .rounded-xl") ?? [])].at(-1) ?? null,
          "[data-markdown-preview] p",
        ),
        approvalCard: surface(panel?.querySelector('[data-app-composer] > div.grid > section[data-testid$="-banner"]'), "h3, p, span"),
      },
    };
  });
  report.pass =
    report.codeOutsideMessages === 0 &&
    report.surfaces.column !== null &&
    report.surfaces.column.worstCaseContrast >= 4.5 &&
    (report.surfaces.promptBar === null || (report.surfaces.promptBar.opaque && report.surfaces.promptBar.textContrast >= 4.5)) &&
    (report.surfaces.bannerCard === null || (report.surfaces.bannerCard.opaque && report.surfaces.bannerCard.textContrast >= 4.5)) &&
    (report.surfaces.promptHint === null || report.surfaces.promptHint.contrast >= 4.5) &&
    (report.surfaces.userBubble === null || report.surfaces.userBubble.textContrast >= 4.5) &&
    (report.surfaces.approvalCard === null || report.surfaces.approvalCard.textContrast >= 4.5);
  if (typeof APPROVAL_SAMPLE !== "undefined" && APPROVAL_SAMPLE) report.approvalSample = await approvalSample();
  console.log(JSON.stringify(report, null, 2));
} else {
  if (typeof TIMING_A !== "string" || typeof TIMING_B !== "string") throw new Error("Supply TIMING_A and TIMING_B thread ids.");
  const THREAD_A = TIMING_A;
  const THREAD_B = TIMING_B;
  const ROUNDS = typeof TIMING_ROUNDS === "number" ? TIMING_ROUNDS : 5;

  /** Opens a thread by URL and returns its last row id once rendering settles. */
  async function lastRowOf(thread) {
    await page.goto(`${ORIGIN}/projects/${PROJECT}/threads/${thread}`, { waitUntil: "networkidle2" });
    await sleep(2500);
    return page.evaluate((thread) => {
      const rows = [...document.querySelectorAll(`[data-timeline-row-id^="${thread}:"]`)];
      return rows.at(-1)?.getAttribute("data-timeline-row-id") ?? null;
    }, thread);
  }

  /** Clicks the sidebar row for `thread` and times it until `lastRow` is in the DOM, plus two frames. */
  function switchTo(thread, lastRow) {
    return page.evaluate(
      (thread, lastRow) =>
        new Promise((resolve, reject) => {
          const link = document.querySelector(`a[data-sidebar-thread-id="${thread}"]`);
          if (!link) return reject(new Error(`No sidebar row for ${thread}`));
          const selector = `[data-timeline-row-id="${CSS.escape(lastRow)}"]`;
          const start = performance.now();
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - start)));
          };
          const observer = new MutationObserver(() => {
            if (document.querySelector(selector) && location.pathname.endsWith(thread)) finish();
          });
          observer.observe(document.body, { childList: true, subtree: true });
          link.click();
          if (document.querySelector(selector) && location.pathname.endsWith(thread)) finish();
          setTimeout(() => {
            if (!done) {
              observer.disconnect();
              reject(new Error(`Timed out waiting for ${lastRow}`));
            }
          }, 10000);
        }),
      thread,
      lastRow,
    );
  }

  const lastA = await lastRowOf(THREAD_A);
  // Rows in collapsed sidebar groups are not rendered; open the groups.
  await page.evaluate(() => {
    for (const button of document.querySelectorAll("button[aria-expanded=false]")) {
      if (/^(Inactive|Settled) \(/.test(button.textContent.trim())) button.click();
    }
  });
  const lastB = await lastRowOf(THREAD_B);
  if (!lastA || !lastB) throw new Error("A timing thread rendered no rows");
  const visible = await page.evaluate(() => document.visibilityState);
  const chat = await page.evaluate(() => document.documentElement.hasAttribute("data-gnx-chat"));
  const toA = [];
  const toB = [];
  for (let round = 0; round < ROUNDS; round += 1) {
    toA.push(await switchTo(THREAD_A, lastA));
    await sleep(600);
    toB.push(await switchTo(THREAD_B, lastB));
    await sleep(600);
  }
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  };
  const all = [...toA, ...toB];
  console.log(
    JSON.stringify({
      label: typeof LABEL === "string" ? LABEL : null,
      chatEnabled: chat,
      visible,
      switchesMs: { toA: toA.map(Math.round), toB: toB.map(Math.round) },
      medianMs: Math.round(median(all) * 10) / 10,
    }),
  );
}
undefined;
