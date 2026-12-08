// @vitest-environment jsdom
// Pages from captured fixtures: bbPage loads a region into the test's document and makes variants by
// small named edits of it, never by new markup.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { attr, bbPage, computed, from, later, remove, text } from "./bb-page.ts";

const dir = mkdtempSync(join(tmpdir(), "bb-page-"));
writeFileSync(
  join(dir, "index.json"),
  JSON.stringify({
    bb: "0.51.0",
    regions: {
      sidebar: { status: "capture", root: "nav", route: "/", state: "three threads", html: { class: "dark" } },
      timeline: { status: "capture", root: "#t", route: "/t", state: "a finished turn" },
      composer: { status: "gap", reason: "not captured yet" },
    },
  }),
);
writeFileSync(join(dir, "sidebar.html"), '<nav><a data-row="thr_0001">One</a><a data-row="thr_0002">Two</a></nav>');
writeFileSync(join(dir, "timeline.html"), '<div id="t"><p class="reply">Done</p><span data-mark="check"></span></div>');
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
    expect(document.body.innerHTML).toBe('<div id="t"><p class="reply">Done</p><span data-mark="check"></span><a data-row="thr_0002">Two</a></div>');
  });

  it("P4: an edit whose selector matches nothing throws, so a stale edit can't pass silently", () => {
    expect(() => page("sidebar", [remove(".gone")])).toThrow('bbPage: sidebar: remove(".gone") matches nothing');
    expect(() => page("sidebar", [text(".gone", "x")])).toThrow('bbPage: sidebar: text(".gone") matches nothing');
    expect(() => page("sidebar", [attr(".gone", "x", "y")])).toThrow('bbPage: sidebar: attr(".gone") matches nothing');
    expect(() => page("sidebar", [later(".gone", 1)])).toThrow('bbPage: sidebar: later(".gone") matches nothing');
    expect(() => page("sidebar", [computed(".gone", {})])).toThrow('bbPage: sidebar: computed(".gone") matches nothing');
    expect(() => page("sidebar", [from("timeline", ".gone", "nav")])).toThrow('bbPage: sidebar: from("timeline", ".gone") matches nothing');
    expect(() => page("sidebar", [from("timeline", ".reply", ".gone")])).toThrow('bbPage: sidebar: from(…, ".gone") matches nothing');
  });
});
