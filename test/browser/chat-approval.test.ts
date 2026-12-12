// @vitest-environment jsdom
// chat.js's approval sample: APPROVAL_SAMPLE is BB 0.51's own approval card, from the banner.approval
// capture (approval-card.ts), and approvalSample puts it in the banner stack, Tabs through it and
// takes it out. The page is the same capture with its own card removed, as a thread with no approval
// waiting. jsdom has no Tab order of its own: the stub page moves focus to the next control.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { approvalCard } from "./approval-card";
import { BB, bbPage, remove } from "./bb-page";
import { runInPage, SLEEP_FAST } from "./probe-harness";

const CARD = BB.approvalBanner!.css;
const STACK = BB.bannerStack!.css;
const FOCUSABLE = "button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])";

afterEach(() => {
  document.body.innerHTML = "";
});

/** chat.js's approvalSample, compiled with the page, sleep and registry it runs with. */
function approvalSampleOf(page: unknown): (markup: string) => Promise<{ steps: Array<{ inCard: boolean; label: string }>; card: { marked: boolean; text: string }; keyboard: boolean } | null> {
  const source = readFileSync(join(__dirname, "chat.js"), "utf8");
  const start = source.indexOf("async function approvalSample(");
  const end = source.indexOf("\n}\n", start);
  if (start < 0 || end < 0) throw new Error("chat.js no longer declares approvalSample; update this test");
  return new Function("page", "BB", `${SLEEP_FAST}\n${source.slice(start, end + 2)}\nreturn approvalSample;`)(page, BB);
}

/** The page: evaluate runs in this document; Tab moves focus to the next control in document order. */
function stubPage() {
  return {
    evaluate: async (fn: (...args: unknown[]) => unknown, ...args: unknown[]) => runInPage(fn, ...args),
    keyboard: {
      press: async (key: string) => {
        if (key !== "Tab") throw new Error(`the stub page only presses Tab, not ${key}`);
        const controls = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)];
        controls[controls.indexOf(document.activeElement as HTMLElement) + 1]?.focus();
      },
    },
  };
}

const capturedCard = () => {
  bbPage("banner.approval");
  return document.querySelector(CARD)!;
};

/** Attributes that name an element by id. */
const ID_REFERENCES = ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns", "for"];

it("takes BB's own card from the capture, without the capture's computed styles, BB's run-time layout hooks or React's ids", () => {
  const captured = capturedCard();
  const host = document.createElement("template");
  host.innerHTML = approvalCard();
  const card = host.content.firstElementChild!;
  expect(host.content.children).toHaveLength(1);
  expect(card.matches(CARD)).toBe(true);
  const all = (root: Element) => [root, ...root.querySelectorAll("*")];
  expect(all(card).map((el) => el.localName)).toEqual(all(captured).map((el) => el.localName));
  expect(card.textContent).toBe(captured.textContent);
  expect(all(card).flatMap((el) => el.getAttributeNames().filter((name) => name.startsWith("data-computed")))).toEqual([]);
  // BB's sticky-footer hook sets both at run time: the copy has neither.
  expect(captured.getAttribute("style")).toBe("max-height: 0px;");
  expect(captured.hasAttribute("data-sticky-footer-flex")).toBe(true);
  expect(card.hasAttribute("style")).toBe(false);
  expect(card.hasAttribute("data-sticky-footer-flex")).toBe(false);
  // React's ids are renamed to the probe's own, and each reference still names an element in the card.
  const ids = (root: Element) => all(root).flatMap((el) => (el.id === "" ? [] : [el.id]));
  expect(ids(captured).length).toBeGreaterThan(0);
  expect(ids(card).filter((id) => !/^gnx-probe-/.test(id))).toEqual([]);
  expect(new Set(ids(card)).size).toBe(ids(captured).length);
  const references = (root: Element) => all(root).flatMap((el) => ID_REFERENCES.flatMap((name) => (el.getAttribute(name) ?? "").split(/\s+/).filter((id) => id !== "")));
  expect(references(card).length).toBe(references(captured).length);
  expect(references(card).filter((id) => !ids(card).includes(id))).toEqual([]);
  // Every other attribute is the capture's.
  const changed = (el: Element, name: string) => name.startsWith("data-computed") || name === "id" || ID_REFERENCES.includes(name) || (el.matches(CARD) && (name === "style" || name === "data-sticky-footer-flex"));
  const rest = (el: Element) => el.getAttributeNames().filter((name) => !changed(el, name)).map((name) => `${name}=${el.getAttribute(name)}`);
  expect(all(card).map(rest)).toEqual(all(captured).map(rest));
});

it("puts the card in the banner stack, Tabs through its first five controls and takes it out", async () => {
  const controls = [...capturedCard().querySelectorAll(FOCUSABLE)].map((el) => el.getAttribute("aria-label") ?? el.textContent!.trim());
  expect(controls.length).toBeGreaterThanOrEqual(5);
  bbPage("banner.approval", [remove(CARD)]);
  expect(document.querySelector(CARD)).toBeNull();
  const stack = document.querySelector(STACK)!;
  const others = [...stack.children];
  const markup = others.map((el) => el.outerHTML);
  expect(others.length).toBeGreaterThan(0);

  const result = await approvalSampleOf(stubPage())(approvalCard());

  expect(result!.steps.map((step) => step.label)).toEqual(controls.slice(0, 5));
  expect(result!.steps.every((step) => step.inCard)).toBe(true);
  expect(result!.keyboard).toBe(true);
  // Unrestyled in jsdom: genui-next's markers never ran.
  expect(result!.card.marked).toBe(false);
  expect(document.querySelector(CARD)).toBeNull();
  expect(document.querySelector("[data-gnx-probe]")).toBeNull();
  // The stack's own children are the same nodes, unchanged.
  expect([...stack.children]).toEqual(others);
  expect(others.map((el) => el.outerHTML)).toEqual(markup);
});

it("reports nothing on a page without a banner stack", async () => {
  bbPage("banner.approval", [remove(STACK)]);
  expect(await approvalSampleOf(stubPage())(approvalCard())).toBeNull();
});
