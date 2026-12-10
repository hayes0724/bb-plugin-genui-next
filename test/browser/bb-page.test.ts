// @vitest-environment jsdom
// Pages from captured fixtures: bbPage loads a region into the test's document and makes variants by
// small named edits of it, never by new markup.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { attr, BB, bbOwnOf, bbPage, computed, computedOf, from, later, own, remove, replyPage, text } from "./bb-page.ts";

const dir = mkdtempSync(join(tmpdir(), "bb-page-"));
writeFileSync(
  join(dir, "index.json"),
  JSON.stringify({
    bb: "0.51.0",
    regions: {
      sidebar: { status: "capture", root: "nav", route: "/", state: "three threads", html: { class: "dark" }, htmlComputed: { color: "rgb(200, 200, 200)", "font-family": "Inter" } },
      timeline: { status: "capture", root: "#t", route: "/t", state: "a finished turn" },
      "timeline.on": { status: "capture", root: "#t", route: "/t", state: "a finished turn, restyled" },
      "timeline.short": { status: "capture", root: "#t", route: "/t", state: "another shape" },
      "timeline.tags": { status: "capture", root: "#t", route: "/t", state: "another shape" },
      composer: { status: "gap", reason: "not captured yet" },
    },
  }),
);
writeFileSync(join(dir, "sidebar.html.snap"), '<nav><a data-row="thr_0001">One</a><a data-row="thr_0002">Two</a></nav>');
writeFileSync(join(dir, "timeline.html.snap"), '<div id="t"><p class="reply">Done</p><span data-mark="check"></span></div>');
writeFileSync(join(dir, "timeline.on.html.snap"), '<div id="t" data-gnx-x=""><p class="reply" data-computed=\'{"padding-left":"3px"}\'>Done</p><span data-mark="check"></span></div>');
writeFileSync(join(dir, "timeline.short.html.snap"), '<div id="t"><p class="reply">Done</p></div>');
writeFileSync(join(dir, "timeline.tags.html.snap"), '<div id="t"><p class="reply">Done</p><b></b></div>');
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => {
  vi.useRealTimers();
  document.documentElement.removeAttribute("class");
});

const page = (region: string, edits: Parameters<typeof bbPage>[1] = []) => bbPage(region, edits, { fixtures: dir });

describe("bbPage", () => {
  it("P1: loads a captured region into the document, with its <html> attributes; a gap region refuses with its reason", () => {
    const root = page("sidebar");
    expect(document.body.innerHTML).toBe('<nav><a data-row="thr_0001">One</a><a data-row="thr_0002">Two</a></nav>');
    expect(root).toBe(document.querySelector("nav"));
    expect(document.documentElement.getAttribute("class")).toBe("dark");
    page("timeline");
    expect(document.body.innerHTML).toBe('<div id="t"><p class="reply">Done</p><span data-mark="check"></span></div>');
    expect(document.documentElement.hasAttribute("class")).toBe(false);
    expect(() => page("composer")).toThrow("bbPage: composer is not captured (not captured yet)");
    expect(() => page("nowhere")).toThrow("bbPage: nowhere is not in the fixture index");
  });

  it("P2: remove, text, attr and computed edit the captured nodes in place", () => {
    page("sidebar", [remove('[data-row="thr_0002"]'), text('[data-row="thr_0001"]', "Renamed"), attr("nav", "aria-busy", "true"), attr("a", "data-row", null)]);
    expect(document.body.innerHTML).toBe('<nav aria-busy="true"><a>Renamed</a></nav>');
    page("sidebar", [remove("a")]);
    expect(document.body.innerHTML).toBe("<nav></nav>");
    page("timeline", [computed(".reply", { overflow: "hidden" }), computed(".reply", { "font-size": "14px" }), computed("[data-mark]", { display: "none" }, "data-computed-bb")]);
    expect(JSON.parse(document.querySelector(".reply")!.getAttribute("data-computed")!)).toEqual({ overflow: "hidden", "font-size": "14px" });
    expect(document.querySelector("[data-mark]")!.getAttribute("data-computed-bb")).toBe('{"display":"none"}');
  });

  it("P3: later takes a node out and puts it back where it was after the delay; from brings in a node of another region", () => {
    vi.useFakeTimers();
    page("timeline", [later(".reply", 500)]);
    expect(document.querySelector(".reply")).toBeNull();
    vi.advanceTimersByTime(499);
    expect(document.querySelector(".reply")).toBeNull();
    vi.advanceTimersByTime(1);
    expect(document.body.innerHTML).toBe('<div id="t"><p class="reply">Done</p><span data-mark="check"></span></div>');
    page("timeline", [from("sidebar", '[data-row="thr_0002"]', "#t")]);
    expect(document.body.innerHTML).toBe('<div id="t"><p class="reply">Done</p><span data-mark="check"></span><a data-row="thr_0002" data-computed="{&quot;font-family&quot;:&quot;Inter&quot;,&quot;color&quot;:&quot;rgb(200, 200, 200)&quot;}">Two</a></div>');
  });

  it("P5: computedOf reads a captured style: the element's own, an ancestor's when inherited, else the initial value; an edit wins", () => {
    page("timeline", [computed("#t", { "font-family": "Inter", color: "rgb(1, 1, 1)", gap: "4px" }), computed(".reply", { opacity: "0.5" })]);
    const reply = document.querySelector(".reply")!;
    expect(computedOf(reply, "font-family")).toBe("Inter");
    expect(computedOf(reply, "opacity")).toBe("0.5");
    expect(computedOf(reply, "gap")).toBe("normal");
    expect(computedOf(reply, "padding-top")).toBe("0px");
    expect(computedOf(reply, "border-top-color")).toBe("rgb(1, 1, 1)");
    expect(computedOf(reply, "content", "::before")).toBe("none");
    expect(() => computedOf(reply, "width")).toThrow("computedOf: width is recorded on a ::before only");
    expect(() => computedOf(reply, "cursor")).toThrow("computedOf: cursor is not a property the capture records (bb-dom.js COMPUTED)");
    expect(computedOf(document.querySelector("#t")!, "gap")).toBe("4px");
    page("timeline", [computed(".reply", { color: "rgb(2, 2, 2)" })]);
    expect(() => computedOf(document.querySelector("[data-mark]")!, "color")).toThrow("computedOf: nothing above <span> states color");
  });

  it("P6: a node moved by from or later keeps the styles it inherited where it was captured", () => {
    vi.useFakeTimers();
    // The sidebar's <html> styles reach its rows; brought into the timeline, a row keeps them.
    page("timeline", [computed("#t", { color: "rgb(1, 1, 1)", "font-family": "Mono" }), from("sidebar", '[data-row="thr_0002"]', "#t")]);
    const row = document.querySelector('#t [data-row="thr_0002"]')!;
    expect(computedOf(row, "color")).toBe("rgb(200, 200, 200)");
    expect(computedOf(row, "font-family")).toBe("Inter");
    // Out and back: what it inherited is written on it before it goes.
    page("sidebar", [later('[data-row="thr_0001"]', 10)]);
    vi.advanceTimersByTime(10);
    expect(JSON.parse(document.querySelector('[data-row="thr_0001"]')!.getAttribute("data-computed")!)).toEqual({ color: "rgb(200, 200, 200)", "font-family": "Inter" });
    expect(document.documentElement.getAttribute("data-computed")).toBe('{"color":"rgb(200, 200, 200)","font-family":"Inter"}');
  });

  it("P4: an edit whose selector matches nothing throws, so a stale edit can't pass silently", () => {
    expect(() => page("sidebar", [remove(".gone")])).toThrow('bbPage: sidebar: remove(".gone") matches nothing');
    expect(() => page("sidebar", [text(".gone", "x")])).toThrow('bbPage: sidebar: text(".gone") matches nothing');
    expect(() => page("sidebar", [attr(".gone", "x", "y")])).toThrow('bbPage: sidebar: attr(".gone") matches nothing');
    expect(() => page("sidebar", [later(".gone", 1)])).toThrow('bbPage: sidebar: later(".gone") matches nothing');
    expect(() => page("sidebar", [computed(".gone", {})])).toThrow('bbPage: sidebar: computed(".gone") matches nothing');
    expect(() => page("sidebar", [from("timeline", ".gone", "nav")])).toThrow('bbPage: sidebar: from("timeline", ".gone") matches nothing');
    expect(() => page("sidebar", [from("timeline", ".reply", ".gone")])).toThrow('bbPage: sidebar: from(…, ".gone") matches nothing');
    expect(() => page("sidebar", [own(".gone", "<p></p>")])).toThrow('bbPage: sidebar: own(".gone") matches nothing');
  });

  it("P8: replyPage is the captured thread page with genui-next's markup in the reply's fence mount, its captured fence gone", () => {
    replyPage('<div data-gnx-fence="" data-gnx-x="">mine</div>');
    expect(document.querySelectorAll("[data-gnx-fence]")).toHaveLength(1);
    expect(document.querySelector(BB.fenceMount!.css)!.querySelector("[data-gnx-x]")!.textContent).toBe("mine");
    expect(document.querySelector("[data-gnx-x]")!.closest(BB.messageColumn!.css)).not.toBe(null);
  });

  it("P9: each load is a fresh copy of the capture: one page's edits never reach the next load of its region", () => {
    page("sidebar", [remove('a[data-row="thr_0002"]'), text('a[data-row="thr_0001"]', "Edited")]);
    const root = page("sidebar");
    expect([...root.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["One", "Two"]);
  });

  it("P10: bbOwn pairs each captured element with BB's own capture of the page by document order; edits keep the pairs, added markup has none", () => {
    const root = bbPage("timeline.on", [remove("span"), own("#t", '<i data-gnx-x="">mine</i>')], { fixtures: dir, bbOwn: "timeline" });
    const reply = root.querySelector("p")!;
    expect(computedOf(reply, "padding-left")).toBe("3px");
    expect(computedOf(bbOwnOf(reply)!, "padding-left")).toBe("0px");
    expect(bbOwnOf(reply)!.isConnected).toBe(false);
    expect(bbOwnOf(reply)!.outerHTML).toBe('<p class="reply">Done</p>');
    expect(bbOwnOf(root)!.id).toBe("t");
    expect(bbOwnOf(root)!.hasAttribute("data-gnx-x")).toBe(false);
    expect(bbOwnOf(root.querySelector("i")!)).toBe(null);
    // A page loaded without a twin has none.
    expect(bbOwnOf(page("timeline").querySelector("p")!)).toBe(null);
  });

  it("P11: a twin of another shape refuses: one element more or less, or another tag in its place", () => {
    expect(() => bbPage("timeline", [], { fixtures: dir, bbOwn: "timeline.short" })).toThrow("bbPage: timeline and its twin timeline.short differ at element 2: <span> and nothing");
    expect(() => bbPage("timeline", [], { fixtures: dir, bbOwn: "timeline.tags" })).toThrow("bbPage: timeline and its twin timeline.tags differ at element 2: <span> and <b>");
    expect(() => bbPage("timeline.short", [], { fixtures: dir, bbOwn: "timeline" })).toThrow("bbPage: timeline.short and its twin timeline differ at element 2: nothing and <span>");
    expect(() => bbPage("timeline", [], { fixtures: dir, bbOwn: "composer" })).toThrow("bbPage: composer is not captured");
  });

  it("P7: own appends genui-next's own markup to the first match, after what is captured there, and nowhere else", () => {
    const root = page("sidebar", [own("a", '<span data-gnx-x="">mine</span>')]);
    const [first, second] = [...root.querySelectorAll("a")];
    expect(first!.innerHTML).toBe('One<span data-gnx-x="">mine</span>');
    expect(second!.innerHTML).toBe("Two");
  });
});
