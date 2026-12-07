// @vitest-environment jsdom
//
// Button answers on the fake host: the overlay's composer feed, an
// openui-lang fence with Buttons, and the harness composer standing in for
// the thread's message box. A click stages, nothing sends, and only a
// submission folds the card. Each test loads a fresh module graph.
import { act, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSetAnswer } from "../active-answer";
import { componentPath } from "../paths";
import { scanFence } from "../fence-scan";
import { createFenceMemory, fenceCode, FENCE_MEMORY, type FenceMemory } from "./fence-memory";
import { coreAnswer, customAnswer, RECIPES } from "./fixtures";

type Status = "streaming" | "closed" | "unclosed";
const message = { id: "m1", threadId: "t1", turnId: null, projectId: "p1" };
const KEY = "m1#openui-lang#0";
const QUESTION = 'root = CoreCardV1("Deploy now?", [CoreStackV1([yes, no], "horizontal")])\nyes = InteractiveButtonV1("Deploy", "Yes, deploy it")\nno = InteractiveButtonV1("Wait")';

const withButtons = (seq = 1): ActiveSetAnswer => coreAnswer({}, [], seq);

async function load() {
  const app = await loadPluginApp(() => import("../../../app"));
  const { activeStore } = await import("../active-store");
  const { fenceMemory } = await import("./fence-memory");
  const sdk = await import("@get-bb/plugin-sdk/app");
  // clearAll leaves sent answers pending; dispose drops that flush, which would otherwise land in the next test's storage.
  teardown.push(() => {
    fenceMemory.clearAll();
    fenceMemory.dispose();
  });
  const fenceReg = app.codeFenceRenderers.find((r) => r.id === "openui-fence")!;
  const syncReg = app.appOverlays.find((r) => r.id === "genui-sync")!;
  const Sync = syncReg.component;
  const props = (code: string, status: Status) => ({
    code,
    status,
    language: "openui-lang",
    index: 0,
    message,
    Original: () => <pre data-gnx-test-original="">{code}</pre>,
  });
  const rpc = vi.fn(() => withButtons());
  let handles: readonly PluginComposerApi[] = [];
  function Probe() {
    handles = sdk.useComposers();
    return null;
  }
  return {
    fenceMemory,
    rpc,
    admit: (answer: ActiveSetAnswer) => act(() => activeStore.admit(answer)),
    activeStore,
    /** The overlay, with the thread's message box holding `text`. */
    overlay(text = "", threadId = "t1") {
      const slot = renderSlot(
        {
          component: () => (
            <>
              <Probe />
              <Sync />
            </>
          ),
        },
        {},
        { rpc: { "genui.activeSet": rpc } as never, context: { threadId, projectId: "p1" }, composer: { text } },
      );
      teardown.push(() => slot.lifecycle.unmount());
      return Object.assign(slot, { handle: () => handles[0]! });
    },
    fence(code: string, status: Status = "closed", options: { experimental_copyToClipboard?: (content: unknown) => Promise<boolean> } = {}) {
      const slot = renderSlot(fenceReg, props(code, status), { rpc: { "genui.activeSet": rpc } as never, ...options });
      const Fence = fenceReg.component;
      teardown.push(() => slot.unmount());
      return Object.assign(slot, {
        update: (next: string, nextStatus: Status = "closed") => slot.lifecycle.rerender(<Fence {...props(next, nextStatus)} />),
      });
    },
  };
}

const flush = () => act(async () => void (await new Promise<void>((resolve) => setTimeout(resolve, 0))));
const button = (slot: RenderedSlot, label: string) =>
  [...slot.container.querySelectorAll<HTMLButtonElement>('[data-gnx-fence-view="interactive.button"]')].find((b) => b.textContent?.startsWith(label))!;
const status = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-answer-status]")?.textContent ?? "";
const summary = (slot: RenderedSlot) => slot.container.querySelector("[data-gnx-answer-summary]");
const click = (el: Element) => act(() => void fireEvent.click(el));

let requests: string[] = [];
/** Every slot and memory this test made, so none outlives it: an old fence memory would flush into the next test's storage. */
let teardown: Array<() => void> = [];
beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  requests = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      requests.push("fetch");
      return Promise.reject(new Error("no requests"));
    }),
  );
  vi.spyOn(XMLHttpRequest.prototype, "open").mockImplementation(() => void requests.push("xhr"));
});
/** Unmounts every slot and drops every memory's pending writes. */
function tearDown() {
  for (const fn of teardown.reverse()) fn();
  teardown = [];
}
afterEach(() => {
  tearDown();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a Button pick on the fake host", () => {
  it("stages the answer of a Button a Custom recipe draws, under the node's place in the template", async () => {
    const host = await load();
    host.rpc.mockImplementation(() => customAnswer([RECIPES.ask]));
    const overlay = host.overlay("Before I decide:");
    host.admit(customAnswer([RECIPES.ask]));
    expect(host.activeStore.getState().answer?.recipes.map((r) => r.id)).toEqual(["custom/ask-card@1"]);
    const card = host.fence('root = AskCardV1("Deploy now?", "Yes, deploy it")');
    await flush();
    await click(button(card, "Ask"));
    expect(status(card)).toBe("Added to your message");
    expect(overlay.inspection.composer.draft.text).toBe("Before I decide:\n\nYes, deploy it");
    expect(button(card, "Ask").getAttribute("aria-pressed")).toBe("true");
    expect(requests).toEqual([]);
  });

  it("stages the answer of a Button drawn two recipes deep", async () => {
    const host = await load();
    const answer = () => customAnswer([RECIPES.ask, RECIPES.askOuter]);
    host.rpc.mockImplementation(answer);
    const overlay = host.overlay("");
    host.admit(answer());
    const card = host.fence('root = AskOuterV1("Deploy now?", "Yes, deploy it")');
    await flush();
    await click(button(card, "Ask"));
    expect(status(card)).toBe("Added to your message");
    expect(overlay.inspection.composer.draft.text).toBe("Yes, deploy it");
    expect(button(card, "Ask").getAttribute("aria-pressed")).toBe("true");
  });

  it("stages the answer after the person's text, says so, and sends nothing", async () => {
    const host = await load();
    const overlay = host.overlay("Before I decide:");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    const yes = button(card, "Deploy");
    expect(yes.getAttribute("aria-pressed")).toBe("false");
    expect(yes.getAttribute("aria-describedby")).toBe(card.container.querySelector("[data-gnx-answer-status]")!.id);

    await click(yes);
    expect(overlay.inspection.composer.draft.text).toBe("Before I decide:\n\nYes, deploy it");
    expect(button(card, "Deploy").getAttribute("aria-pressed")).toBe("true");
    expect(status(card)).toBe("Added to your message");
    expect(overlay.inspection.composer.submits).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("switches to another Button's answer, then withdraws it", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    await click(button(card, "Wait"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi\n\nWait");
    expect(button(card, "Deploy").getAttribute("aria-pressed")).toBe("false");
    expect(button(card, "Wait").getAttribute("aria-pressed")).toBe("true");
    await click(button(card, "Wait"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi");
    expect(status(card)).toBe("Removed from your message");
  });

  it("keeps what the person types after the pick, in the same draft", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    await overlay.behavior.setComposerText(`${overlay.inspection.composer.draft.text}\nthanks`);
    await click(button(card, "Wait"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi\n\nWait\nthanks");
  });

  it("folds only once a queued submission is accepted, and stays folded when mounted again", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    expect(button(card, "Deploy").disabled).toBe(false);

    // The person sends, scheduled so it queues: the harness clears the draft and reports it.
    await act(() => overlay.handle().submit({ sendAt: Date.now() + 86_400_000 }));
    expect(overlay.inspection.composer.submits).toHaveLength(1); // the person's own send only
    expect(button(card, "Deploy").disabled).toBe(true);
    expect(button(card, "Wait").disabled).toBe(true);
    expect(button(card, "Deploy").getAttribute("data-gnx-answer-state")).toBe("sent");
    // One summary at normal contrast, outside the disabled buttons; BB may only have queued it, so "Submitted".
    expect(button(card, "Deploy").textContent).toBe("Deploy");
    expect(status(card)).toBe("Submitted answer · Yes, deploy it");
    expect(summary(card)).toBeNull();
    expect(card.container.querySelector("[data-gnx-answer-status]")!.className).toContain("text-foreground");

    // Mounted again in the same window: still folded, still one summary.
    card.lifecycle.unmount();
    const again = host.fence(QUESTION);
    await flush();
    expect(button(again, "Deploy").disabled).toBe(true);
    expect(button(again, "Deploy").textContent).toBe("Deploy");
    expect(`${status(again)}${summary(again)?.textContent ?? ""}`).toBe("Submitted answer · Yes, deploy it");
    expect(requests).toEqual([]);
  });

  it("stays folded through a clear of remembered card data, here and after a reload: the answer cannot be sent twice", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    await act(() => overlay.handle().submit());
    expect(status(card)).toBe("Submitted answer · Yes, deploy it");

    let result: unknown;
    act(() => void (result = host.fenceMemory.clearAll()));
    await flush();
    expect(result).toMatchObject({ outcome: "cleared" });
    expect([button(card, "Deploy").disabled, button(card, "Wait").disabled, button(card, "Deploy").getAttribute("data-gnx-answer-state")]).toEqual([true, true, "sent"]);
    expect(`${status(card)}${summary(card)?.textContent ?? ""}`).toBe("Submitted answer · Yes, deploy it");
    await click(button(card, "Wait"));
    expect(overlay.inspection.composer.submits).toHaveLength(1);

    // A reload: page hide (which writes what is pending), then a fresh module graph.
    act(() => void window.dispatchEvent(new Event("pagehide")));
    card.lifecycle.unmount();
    overlay.lifecycle.unmount();
    vi.resetModules();
    const reloaded = await load();
    reloaded.overlay("");
    reloaded.admit(withButtons());
    const restored = reloaded.fence(QUESTION);
    await flush();
    expect([button(restored, "Deploy").disabled, summary(restored)?.textContent]).toEqual([true, "Submitted answer · Yes, deploy it"]);
    expect(requests).toEqual([]);
  });

  it("restores the summary silently after a reload, outside any live region", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    await act(() => overlay.handle().submit());
    host.fenceMemory.flush();
    card.lifecycle.unmount();
    overlay.lifecycle.unmount();

    // A new page: a fresh module graph over the same localStorage.
    vi.resetModules();
    const reloaded = await load();
    reloaded.overlay("");
    reloaded.admit(withButtons());
    const restored = reloaded.fence(QUESTION);
    await flush();
    expect(button(restored, "Deploy").disabled).toBe(true);
    expect(status(restored)).toBe("");
    expect(summary(restored)?.textContent).toBe("Submitted answer · Yes, deploy it");
    expect(summary(restored)?.closest("button, [role=status], [aria-live]")).toBeNull();
    expect(summary(restored)?.className).toContain("text-foreground");
    expect(restored.container.querySelectorAll("[data-gnx-answer-summary]")).toHaveLength(1);
    expect(requests).toEqual([]);
  });

  it("presses only the clicked one of two buttons with the same answer, and moves the press between them", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const twins = 'root = CoreStackV1([now, go], "horizontal")\nnow = InteractiveButtonV1("Deploy now", "Yes")\ngo = InteractiveButtonV1("Go ahead", "Yes")';
    const card = host.fence(twins);
    await flush();
    await click(button(card, "Deploy now"));
    expect(button(card, "Deploy now").getAttribute("aria-pressed")).toBe("true");
    expect(button(card, "Go ahead").getAttribute("aria-pressed")).toBe("false");
    await click(button(card, "Go ahead"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi\n\nYes");
    expect(button(card, "Deploy now").getAttribute("aria-pressed")).toBe("false");
    expect(button(card, "Go ahead").getAttribute("aria-pressed")).toBe("true");
    await act(() => overlay.handle().submit());
    expect(button(card, "Go ahead").getAttribute("data-gnx-answer-state")).toBe("sent");
    expect(button(card, "Deploy now").getAttribute("data-gnx-answer-state")).toBe("folded");
  });

  it("joins a Button's label and answer with a $variable, and a pick follows the value at the click", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const code = '$a = 2\nroot = CoreStackV1([s, b])\ns = InteractiveSliderV1("Level", $a, 0, 10)\nb = InteractiveButtonV1("Level " + $a, "I pick level " + $a)';
    const card = host.fence(code);
    await flush();
    await click(button(card, "Level 2"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi\n\nI pick level 2");
    const range = card.container.querySelector<HTMLInputElement>('input[type="range"]')!;
    act(() => {
      fireEvent.keyDown(range, { key: "ArrowRight" });
      fireEvent.keyUp(range, { key: "ArrowRight" });
    });
    // The staged answer was level 2's: this Button now answers level 3, so it is not pressed.
    expect(button(card, "Level 3").getAttribute("aria-pressed")).toBe("false");
    await click(button(card, "Level 3"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi\n\nI pick level 3");
    expect(button(card, "Level 3").getAttribute("aria-pressed")).toBe("true");
  });

  it("stages a joined answer cut at its bound during evaluation, on a code-point boundary", async () => {
    const host = await load();
    const overlay = host.overlay("");
    host.admit(withButtons());
    // 499 x's, then an emoji whose two halves straddle the 500th code unit, then the value.
    const card = host.fence(`$a = 1\nroot = InteractiveButtonV1("Go", "${"x".repeat(499)}🙂" + $a)`);
    await flush();
    await click(button(card, "Go"));
    expect(overlay.inspection.composer.draft.text).toBe("x".repeat(499));
    expect(button(card, "Go").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows nothing sent for the same fence once its program changes", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    await act(() => overlay.handle().submit());
    card.update(QUESTION.replace("Deploy now?", "Deploy later?"));
    await flush();
    expect(button(card, "Deploy").disabled).toBe(false);
    expect(summary(card)).toBeNull();
    expect(status(card)).not.toContain("Submitted");
  });

  it("shows nothing staged after the sheet empties while the card is away (B2)", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    card.lifecycle.unmount();
    await overlay.behavior.setComposerText("Hi, something else");
    const again = host.fence(QUESTION);
    await flush();
    expect(button(again, "Deploy").getAttribute("aria-pressed")).toBe("false");
  });

  it("restores a staged pick on a remount while its line is in the draft", async () => {
    const host = await load();
    host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    card.lifecycle.unmount();
    const again = host.fence(QUESTION);
    await flush();
    expect(button(again, "Deploy").getAttribute("aria-pressed")).toBe("true");
  });

  it("disables the buttons while the fence streams", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION, "streaming");
    await flush();
    const states = () => ["Deploy", "Wait"].map((label) => [button(card, label).disabled, button(card, label).getAttribute("data-gnx-answer-state")]);
    // Streaming: both Buttons render, disabled, and a click stages nothing.
    expect(states()).toEqual([[true, "idle"], [true, "idle"]]);
    await click(button(card, "Deploy"));
    expect(overlay.inspection.composer.draft.text).toBe("Hi");
    // Closed: the same Buttons, enabled in the close's own render.
    card.update(QUESTION, "closed");
    expect(states()).toEqual([[false, "idle"], [false, "idle"]]);
  });

  it("a test's teardown leaves no fence memory write for the next test's storage", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const host = await load();
      const overlay = host.overlay("Hi");
      host.admit(withButtons());
      const card = host.fence(QUESTION);
      await act(() => vi.advanceTimersByTimeAsync(0));
      await click(button(card, "Deploy"));
      await act(() => overlay.handle().submit());
      expect(status(card)).toBe("Submitted answer · Yes, deploy it");
      // The sent answer waits for the memory's flush; the next test starts after this teardown.
      tearDown();
      localStorage.clear();
      await vi.advanceTimersByTimeAsync(FENCE_MEMORY.flushMs * 4);
      expect(Object.keys(localStorage)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a pick when the Button was turned off after the card rendered", async () => {
    const host = await load();
    const overlay = host.overlay("Hi");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    const yes = button(card, "Deploy");
    // The snapshot changes; the click lands before React re-renders the card.
    host.activeStore.admit(coreAnswer({ [componentPath("interactive/button@1")]: false }, [], 2));
    fireEvent.click(yes);
    await flush();
    expect(overlay.inspection.composer.draft.text).toBe("Hi");
    expect(status(card)).toBe("This button can't be used now");
    expect(card.container.querySelector("[data-gnx-fence-stand-in]")?.textContent).toContain("InteractiveButtonV1 is turned off.");
  });

  it("offers copy and open thread when the thread has no message box (embed)", async () => {
    const host = await load();
    host.overlay("", "t2"); // another thread's composer only
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Deploy"));
    const offer = card.container.querySelector("[data-gnx-answer-offer]")!;
    expect(offer).not.toBeNull();
    expect(offer.textContent).toContain("Yes, deploy it");
    expect(button(card, "Deploy").getAttribute("aria-pressed")).toBe("false");
    const [copy, open] = [...offer.querySelectorAll("button")];
    await click(copy!);
    await click(open!);
    expect(card.inspection.experimental_clipboardWrites).toEqual([{ text: "Yes, deploy it" }]);
    expect(offer.querySelector("[role=status]")?.textContent).toBe("Copied");
    expect(card.inspection.navigateCalls).toEqual([expect.objectContaining({ method: "toThread", threadId: "t1" })]);
    expect(requests).toEqual([]);
  });

  it.each([
    ["refuses", () => Promise.resolve(false)],
    ["throws", () => Promise.reject(new Error("denied"))],
  ])("says so in the offer when the copy %s", async (_, clipboard) => {
    const host = await load();
    host.admit(withButtons());
    const card = host.fence(QUESTION, "closed", { experimental_copyToClipboard: clipboard });
    await flush();
    await click(button(card, "Deploy"));
    const offer = card.container.querySelector("[data-gnx-answer-offer]")!;
    const line = offer.querySelector("[role=status]")!;
    expect(line.textContent).toBe("");
    await click(offer.querySelector("button")!);
    await flush();
    expect(line.textContent).toBe("Couldn't copy. Select the answer and copy it yourself.");
  });

  it("offers the same with no overlay composer at all", async () => {
    const host = await load();
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    await click(button(card, "Wait"));
    expect(card.container.querySelector("[data-gnx-answer-offer]")?.textContent).toContain("Wait");
  });
});

describe("a sent answer and a clear in another window, on the fake host", () => {
  const CARD = `${FENCE_MEMORY.prefix}${KEY}`;
  const CONTRACT = "interactive/button@1#answer";
  const DEPLOY = { sent: "Yes, deploy it", source: "yes" };
  const codeOf = () => {
    const scan = scanFence(QUESTION, { complete: true });
    if (!scan.ok) throw new Error("the question does not scan");
    return fenceCode(scan.text);
  };
  /** Another window's memory on this localStorage. It never hears a clear: it stands for a window that is closed or about to close. */
  const otherWindow = (): FenceMemory =>
    createFenceMemory({
      storage: () => localStorage,
      now: () => Date.now(),
      setTimer: () => null,
      clearTimer: () => {},
      idle: () => {},
      onHide: () => () => {},
      onRemoteClear: () => () => {},
      warn: () => {},
    });
  /** Runs `fn` once, right after the next read of the card's record. */
  function afterCardRead(fn: () => void) {
    const get = Storage.prototype.getItem;
    let done = false;
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, name: string) {
      const value = get.call(this, name);
      if (name === CARD && !done) {
        done = true;
        fn();
      }
      return value;
    });
  }
  /** A reload: a fresh module graph on the same storage, with the card shown again. */
  async function reloaded() {
    vi.resetModules();
    const host = await load();
    host.overlay("");
    host.admit(withButtons());
    const card = host.fence(QUESTION);
    await flush();
    return card;
  }
  const folded = (card: RenderedSlot) => [button(card, "Deploy").disabled, button(card, "Wait").disabled, `${status(card)}${summary(card)?.textContent ?? ""}`];
  /** A window that sends `answer` for the card, writes it and closes. */
  const sendAndClose = (answer: unknown) => {
    const writer = otherWindow();
    writer.setState(KEY, codeOf(), "@answer", CONTRACT, answer, true);
    writer.flush();
    writer.dispose();
  };

  it("shows the answer a window sent and wrote mid-clear before closing, after a reload with no clear event", async () => {
    const clearer = otherWindow();
    clearer.settle(KEY, codeOf(), 640, 74);
    clearer.flush();
    afterCardRead(() => sendAndClose(DEPLOY));
    expect(clearer.clearAll()).toMatchObject({ outcome: "cleared" });
    vi.restoreAllMocks();
    expect(localStorage.getItem(CARD)).toBeNull();
    expect(folded(await reloaded())).toEqual([true, true, "Submitted answer · Yes, deploy it"]);
  });

});
