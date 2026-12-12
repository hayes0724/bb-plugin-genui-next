// @vitest-environment jsdom
// genui-next's running marks over BB's captured running turn, BB 0.51's and 0.52's: the rows whose own
// header shines are marked running, with their icon holder (the loader) and their verb (the shimmer).
// BB 0.51 shines a verb with the class animate-shine and 0.52 with its motion hook (data-motion="shine"),
// so the marks must come from either form.
import { afterEach, describe, expect, it } from "vitest";
import { CHAT_ICON_ATTRIBUTE, CHAT_RUNNING_ATTRIBUTE, CHAT_SHINE_ATTRIBUTE, createChatMarkers, type ChatMarkers } from "../../features/chat/markers";
import { DEFAULT_CHAT_SETTINGS } from "../../features/chat/model";
import { attr, BB, bbPage } from "./bb-page";
import { FIXTURES, FIXTURES_052 } from "./fixtures/files";

const ROW = "[data-timeline-row-id]";
const rowOf = (element: Element) => element.closest(ROW)!.getAttribute("data-timeline-row-id");
const marked = (attribute: string) => [...document.querySelectorAll(`[${attribute}]`)].map(rowOf);

let markers: ChatMarkers | null = null;
afterEach(() => {
  markers?.dispose();
  markers = null;
});

describe.each([
  ["0.51", FIXTURES],
  ["0.52", FIXTURES_052],
])("BB %s's running turn", (_, fixtures) => {
  it("marks the rows whose own header shines running, their icon holders and their shining verbs", () => {
    bbPage("timeline.running", [], { fixtures });
    // BB's running verbs: the summary's ("Running 2 commands") and its running step's.
    const verbs = [...document.querySelectorAll(BB.runningVerb!.css)];
    const shining = verbs.map(rowOf);
    expect(shining).toHaveLength(2);
    expect(shining[0]).toContain(":work-summary:");
    expect(shining[1]).toMatch(/:command:/);
    markers = createChatMarkers();
    markers.apply({ ...DEFAULT_CHAT_SETTINGS });
    expect({ running: marked(CHAT_RUNNING_ATTRIBUTE), icon: marked(CHAT_ICON_ATTRIBUTE), shine: marked(CHAT_SHINE_ATTRIBUTE) }).toEqual({ running: shining, icon: shining, shine: shining });
    expect([...document.querySelectorAll(`[${CHAT_SHINE_ATTRIBUTE}]`)]).toEqual(verbs);
  });

  it("drops the marks when the turn finishes, as BB takes its shimmer off", async () => {
    bbPage("timeline.running", [], { fixtures });
    markers = createChatMarkers();
    markers.apply({ ...DEFAULT_CHAT_SETTINGS });
    // BB re-renders a finished verb without the shimmer: no animate-shine class, no motion hook.
    for (const verb of document.querySelectorAll(BB.runningVerb!.css)) {
      verb.classList.remove("animate-shine", "bb-motion-shine");
      verb.removeAttribute("data-motion");
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect({ running: marked(CHAT_RUNNING_ATTRIBUTE), icon: marked(CHAT_ICON_ATTRIBUTE), shine: marked(CHAT_SHINE_ATTRIBUTE) }).toEqual({ running: [], icon: [], shine: [] });
  });
});

it("BB 0.52's running verb is its shine alone: another motion in a row (a pulse on each step's icon) is no running verb and marks nothing", () => {
  bbPage("timeline.running", [attr(`${ROW} ${BB.stepIcon!.css}`, "data-motion", "pulse")], { fixtures: FIXTURES_052 });
  expect(document.querySelectorAll(`${ROW} [data-motion="pulse"]`).length).toBeGreaterThan(2);
  const verbs = [...document.querySelectorAll(BB.runningVerb!.css)];
  expect(verbs.map((verb) => verb.getAttribute("data-motion"))).toEqual(["shine", "shine"]);
  expect(document.querySelectorAll(`${ROW} ${BB.shine!.css}`)).toHaveLength(2);
  markers = createChatMarkers();
  markers.apply({ ...DEFAULT_CHAT_SETTINGS });
  expect(marked(CHAT_RUNNING_ATTRIBUTE)).toEqual(verbs.map(rowOf));
});

it("BB 0.52's chat-on capture was taken with genui-next 0.1.0, which missed its shimmer: no row is marked running there, as 0.51's are", () => {
  const runningIn = (fixtures: string) => {
    bbPage("timeline.running.chat-on", [], { fixtures });
    return { shining: document.querySelectorAll(BB.runningVerb!.css).length, running: document.querySelectorAll(`[${CHAT_RUNNING_ATTRIBUTE}]`).length };
  };
  expect(runningIn(FIXTURES)).toEqual({ shining: 2, running: 2 });
  expect(runningIn(FIXTURES_052)).toEqual({ shining: 2, running: 0 });
});
