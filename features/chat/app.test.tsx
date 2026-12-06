// @vitest-environment jsdom
// The chat overlay over the whole plugin on a fake host: it follows CLI
// changes through the realtime signal, turning the feature off leaves BB's
// page as it was, unmounting leaves nothing behind, and neither a reduced-
// motion page nor a page with the feature off has anything animating.
import { cleanup } from "@testing-library/react";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../../server";
import { effectiveStyle } from "../contract/surface";
import { CHAT_CODE_ATTRIBUTE, CHAT_ROOT_ATTRIBUTE, CHAT_STYLE_ATTRIBUTE } from "./markers";
import {
  AGENT_LABEL,
  AGENT_LIST_LABEL,
  AGENT_READ_FADE,
  AGENT_READ_LABEL,
  APPROVAL_CARD,
  BANNER_STACK,
  COMMAND_FADE,
  COMMAND_LABEL,
  COMMAND_STEP,
  INLINE_CODE,
  MESSAGE_ACTION,
  PROMPT_BOX,
  READ_FADE,
  READ_STEP,
  SECOND_BANNER,
  SELECTION_BUTTON,
  SUMMARY_STEPS,
  renderChat,
} from "./settings.fixture";

type Host = ReturnType<typeof createFakePluginHost>;
const hosts: Host[] = [];
const mounts: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(mounts.splice(0).map((mount) => mount.dispose()));
  cleanup();
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.harness.lifecycle.dispose()));
});

async function load(): Promise<Host> {
  const host = createFakePluginHost({ pluginId: "genui-next" });
  hosts.push(host);
  await plugin(host.bb);
  return host;
}

async function cli(host: Host, ...argv: string[]): Promise<void> {
  const result = await host.harness.behavior.runCli(["chat", ...argv]);
  expect(result.exitCode, result.stdout).toBe(0);
}

/** Polls until `check` holds; the overlay re-reads over RPC after a signal. */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** jsdom's readings where no rule sets a fill, a font or its size: BB's look on the fixture. */
const NO_FILL = "rgba(0, 0, 0, 0)";
const BB_FONT = "depends on user agent";
const BB_SIZE = "medium";

const markedCount = () => document.querySelectorAll(`[${CHAT_CODE_ATTRIBUTE}]`).length;
const hasRoot = () => document.documentElement.hasAttribute(CHAT_ROOT_ATTRIBUTE);
const styleCount = () => document.querySelectorAll(`style[${CHAT_STYLE_ATTRIBUTE}]`).length;

/**
 * Every element that animates or transitions. jsdom applies no @media rule,
 * so on a jsdom page only ungated rules apply: what a reader who asked for
 * reduced motion gets, since the stylesheet keeps all motion under
 * `prefers-reduced-motion: no-preference` (./styles.test.ts).
 */
function moving(): string[] {
  /** A positive time in a value: `150ms`, `0.2s`; jsdom does not expand the shorthands. */
  const runs = (value: string) => [...value.matchAll(/(\d*\.?\d+)m?s\b/g)].some((match) => parseFloat(match[1]!) > 0);
  return [document.documentElement, ...document.querySelectorAll("*")].flatMap((element) => {
    const name = effectiveStyle(element, "animation-name");
    const values = ["animation", "animation-duration", "transition", "transition-duration"].map((property) =>
      effectiveStyle(element, property),
    );
    const animates = (name !== "" && name !== "none") || values.some(runs);
    return animates ? [`${element.tagName.toLowerCase()} ${name} ${values.join(" | ")}`] : [];
  });
}

describe("chat overlay", () => {
  it("follows the CLI: a part off, the feature off and back on", async () => {
    const host = await load();
    const mount = await renderChat(host);
    mounts.push(mount);
    await until(() => markedCount() === 1, "the inline code mark");
    expect(document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE)).toBe("promptBar mergedBanners approvalCard userBubbles codeChips messageActions selectionPill workRows treeLines monoLabels toolChips loader shimmer unreadMarker");
    expect(effectiveStyle(document.querySelector(INLINE_CODE)!, "box-shadow")).toBe("inset 0 0 0 1px gray");
    // The merged banners: one card, a hairline between banners, none on the first.
    expect(effectiveStyle(document.querySelector(BANNER_STACK)!, "gap")).toBe("0px");
    expect(effectiveStyle(document.querySelector(SECOND_BANNER)!, "border-top-width")).toBe("1px");
    expect(effectiveStyle(document.querySelector(SECOND_BANNER)!, "border-top-color")).toBe("gray");
    expect(effectiveStyle(document.querySelector(`${BANNER_STACK} > section`)!, "border-top-width")).toBe("0px");

    await cli(host, "set", "mergedBanners", "off");
    await mount.update();
    await until(() => document.querySelector("[data-gnx-chat-banners]") === null, "the banner mark to go");
    // BB's own banner border is back.
    expect(effectiveStyle(document.querySelector(`${BANNER_STACK} > section`)!, "border-top-width")).toBe("1px");

    await cli(host, "set", "codeChips", "off");
    await mount.update();
    await until(() => markedCount() === 0, "the mark to go");
    expect(document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE)).toBe("promptBar approvalCard userBubbles messageActions selectionPill workRows treeLines monoLabels toolChips loader shimmer unreadMarker");
    expect(effectiveStyle(document.querySelector(INLINE_CODE)!, "box-shadow")).toBe("");

    await cli(host, "disable");
    await mount.update();
    await until(() => !hasRoot(), "the root attribute to go");
    expect(styleCount()).toBe(0);

    await cli(host, "reset");
    await mount.update();
    await until(() => markedCount() === 1, "the mark to come back");
    expect(styleCount()).toBe(1);
  });

  it("shows where the keyboard is: the prompt box edge darkens while it holds focus, and a focused approval button gets a ring", async () => {
    const host = await load();
    const mount = await renderChat(host);
    mounts.push(mount);
    await until(() => document.querySelector("[data-gnx-chat-prompt]") !== null, "the prompt box mark");
    // jsdom keeps a computed style across a focus change, so focus comes first.
    const prompt = document.querySelector(PROMPT_BOX)!;
    (prompt.querySelector('[role="textbox"]') as HTMLElement).focus();
    expect(effectiveStyle(prompt, "border-top-color")).toBe("darkgray");
    expect(effectiveStyle(prompt, "border-left-color")).toBe("darkgray");

    // Every control in the approval card stays reachable by Tab, in BB's
    // order, and the focused one shows a ring.
    const card = document.querySelector(APPROVAL_CARD)!;
    const buttons = [...card.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Approval needed", "v", "Deny", "Allow for session", "Allow once"]);
    const allow = buttons.at(-1)!;
    allow.focus();
    expect(document.activeElement).toBe(allow);
    expect(effectiveStyle(allow, "outline-style")).toBe("solid");
    expect(effectiveStyle(allow, "outline-width")).toBe("2px");
    expect(effectiveStyle(allow, "outline-color")).toBe("black");
    for (const button of buttons) {
      expect(button.tabIndex, button.textContent!).toBe(0);
      for (const [property, hidden] of [["display", "none"], ["visibility", "hidden"], ["pointer-events", "none"]] as const) {
        expect(effectiveStyle(button, property), `${button.textContent} ${property}`).not.toBe(hidden);
      }
    }
  });

  // The action row clips its overflow with no clearance, so its ring is drawn
  // inside the button; the pill has room for a ring outside.
  for (const [what, selector, offset] of [
    ["a message action", MESSAGE_ACTION, "-2px"],
    ["a selection pill action", SELECTION_BUTTON, "1px"],
  ] as const) {
    it(`rings ${what} that has keyboard focus, and keeps it reachable`, async () => {
      const host = await load();
      const mount = await renderChat(host);
      mounts.push(mount);
      await until(() => document.querySelector("[data-gnx-chat-actions]") !== null && document.querySelector("[data-gnx-chat-selection]") !== null, "the marks");
      const button = document.querySelector(selector) as HTMLButtonElement;
      button.focus();
      expect(document.activeElement).toBe(button);
      expect(button.tabIndex).toBe(0);
      expect(effectiveStyle(button, "outline-style")).toBe("solid");
      expect(effectiveStyle(button, "outline-width")).toBe("2px");
      expect(effectiveStyle(button, "outline-color")).toBe("black");
      expect(effectiveStyle(button, "outline-offset")).toBe(offset);
      for (const [property, hidden] of [["display", "none"], ["visibility", "hidden"], ["pointer-events", "none"]] as const) {
        expect(effectiveStyle(button, property), property).not.toBe(hidden);
      }
    });
  }

  it("draws each tool call row variant, keeps steps on one inset, and leaves BB's rows as they were with the work parts off", async () => {
    const host = await load();
    const mount = await renderChat(host);
    mounts.push(mount);
    await until(() => document.querySelector("[data-gnx-chat-label]") !== null, "the step marks");
    const label = document.querySelector(COMMAND_LABEL)!;
    const read = (property: string) => effectiveStyle(label, property);
    expect([read("background-color"), read("box-shadow"), read("font-family"), read("font-size")]).toEqual(["ivory", "inset 0 0 0 1px gray", "monospace", "0.71875rem"]);
    // Every step BB draws flush starts at the same inset, the file read's and a delegated agent's own included;
    // a summary keeps BB's own room.
    const steps = [...document.querySelectorAll("[data-gnx-chat-step]")];
    expect(steps).toHaveLength(8);
    expect(new Set(steps.filter((step) => step.getAttribute("data-gnx-chat-step") !== "summary").map((step) => effectiveStyle(step, "padding-left")))).toEqual(new Set(["0.1875rem"]));
    expect(effectiveStyle(document.querySelector('[data-gnx-chat-step="summary"]')!, "padding-left")).toBe("0.5rem");
    expect(effectiveStyle(document.querySelector(READ_STEP)!, "min-height")).toBe("1.75rem");
    // A summary's steps hang off a line 6px in from the summary's text, as BB draws a delegated agent's, and sit 6px past it.
    const tree = document.querySelector(SUMMARY_STEPS)!;
    expect(["box-shadow", "margin-left", "padding-left"].map((property) => effectiveStyle(tree, property))).toEqual(["inset 1px 0 0 silver", "0.375rem", "0.375rem"]);

    await cli(host, "set", "toolChips", "outline");
    await mount.update();
    await until(() => document.documentElement.getAttribute("data-gnx-chat-tool-chips") === "outline", "the outline variant");
    expect([read("background-color"), read("box-shadow")]).toEqual([NO_FILL, "inset 0 0 0 1px gray"]);
    expect(effectiveStyle(document.querySelector(AGENT_LABEL)!, "font-family")).toBe(BB_FONT);

    await cli(host, "set", "toolChips", "plain");
    await mount.update();
    await until(() => !document.documentElement.hasAttribute("data-gnx-chat-tool-chips"), "the plain variant");
    expect([read("background-color"), read("box-shadow"), read("font-family"), read("font-size")]).toEqual([NO_FILL, "", "monospace", "0.8125rem"]);
    // The code font is for literals: a command, a file, nested ones included; a description keeps the text font.
    expect([AGENT_READ_LABEL, AGENT_LIST_LABEL, AGENT_LABEL].map((label) => effectiveStyle(document.querySelector(label)!, "font-family"))).toEqual([
      "monospace",
      BB_FONT,
      BB_FONT,
    ]);

    // A finished step's header is readable history: a part that restyles headers lifts BB's fade,
    // a button's and a line step's, and the detail's own, Plain included.
    const fades = () => [COMMAND_FADE, READ_FADE, COMMAND_LABEL, AGENT_READ_FADE].map((selector) => effectiveStyle(document.querySelector(selector)!, "opacity"));
    expect(fades()).toEqual(["1", "1", "1", "1"]);
    await cli(host, "set", "workRows", "off");
    await mount.update();
    await until(() => !document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE)!.includes("workRows"), "work steps off");
    expect(fades(), "with Step labels alone").toEqual(["1", "1", "1", "1"]);
    await cli(host, "set", "monoLabels", "off");
    await mount.update();
    await until(() => !document.documentElement.getAttribute(CHAT_ROOT_ATTRIBUTE)!.includes("monoLabels"), "step labels off");
    // Connectors alone leave the headers as BB draws them.
    expect(effectiveStyle(tree, "box-shadow")).toBe("inset 1px 0 0 silver");
    expect(fades(), "with only connectors").toEqual(["0.4", "0.4", "0.7", "0.4"]);
    await cli(host, "set", "toolChips", "outline");
    await mount.update();
    await until(() => document.documentElement.getAttribute("data-gnx-chat-tool-chips") === "outline", "the outline variant again");
    expect(fades(), "with chips alone").toEqual(["1", "1", "1", "1"]);

    await cli(host, "set", "toolChips", "plain");
    for (const part of ["treeLines", "shimmer", "unreadMarker"]) await cli(host, "set", part, "off");
    await cli(host, "set", "loader", "bb");
    await mount.update();
    await until(
      () =>
        document.querySelector(
          "[data-gnx-chat-step], [data-gnx-chat-dim], [data-gnx-chat-label], [data-gnx-chat-tree], [data-gnx-chat-work], [data-gnx-chat-icon], [data-gnx-chat-shine], [data-gnx-chat-unread], [data-gnx-chat-unread-step]",
        ) === null,
      "the work marks to go",
    );
    expect([read("background-color"), read("box-shadow"), read("font-family"), read("font-size")]).toEqual([NO_FILL, "", BB_FONT, BB_SIZE]);
    expect(fades()).toEqual(["0.4", "0.4", "0.7", "0.4"]);
    expect(effectiveStyle(document.querySelector(COMMAND_STEP)!, "min-height")).toBe("auto");
    expect(["box-shadow", "margin-left", "padding-left"].map((property) => effectiveStyle(tree, property))).toEqual(["", "0", "0"]);
    // The other parts still show.
    expect(effectiveStyle(document.querySelector(INLINE_CODE)!, "box-shadow")).toBe("inset 0 0 0 1px gray");
  });

  it("leaves no mark, attribute, style, observer or frame when unmounted", async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const host = await load();
    const mount = await renderChat(host);
    await until(() => markedCount() === 1, "the inline code mark");
    await mount.dispose();
    expect(markedCount()).toBe(0);
    expect(hasRoot()).toBe(false);
    expect(document.documentElement.hasAttribute("data-gnx-chat-tool-chips")).toBe(false);
    expect(styleCount()).toBe(0);
    expect(disconnect).toHaveBeenCalled();
    const late = document.createElement("div");
    late.innerHTML = "<div data-markdown-preview><p><code>late</code></p></div>";
    document.body.append(late);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(markedCount()).toBe(0);
    late.remove();
  });

  it("has nothing animating with reduced motion, every part on", async () => {
    const host = await load();
    const mount = await renderChat(host);
    mounts.push(mount);
    await until(() => markedCount() === 1, "the inline code mark");
    expect(moving()).toEqual([]);
  });

  it("has nothing animating, and no chat style, with the feature off", async () => {
    const host = await load();
    await cli(host, "disable");
    const mount = await renderChat(host);
    mounts.push(mount);
    expect(hasRoot()).toBe(false);
    expect(styleCount()).toBe(0);
    expect(moving()).toEqual([]);
  });
});
