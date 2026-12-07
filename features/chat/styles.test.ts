// The chat stylesheet's rules, checked on its text: every rule is gated on the
// feature's root attribute and keyed to a part, colours come only from BB's
// theme variables, motion only runs when the reader has not asked for less,
// and the port is credited with its licence.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CHAT_DIM_ATTRIBUTE,
  CHAT_ICON_ATTRIBUTE,
  CHAT_LABEL_ATTRIBUTE,
  CHAT_MARKERS,
  CHAT_ROOT_ATTRIBUTE,
  CHAT_SHINE_ATTRIBUTE,
  CHAT_STEP_ATTRIBUTE,
  CHAT_TREE_ATTRIBUTE,
  CHAT_UNREAD_ATTRIBUTE,
  CHAT_UNREAD_STEP_ATTRIBUTE,
} from "./markers";
import { CHAT_PARTS } from "./model";
import { CHAT_CSS, LOADER_PERIODS, loaderPeriod, phaseProperty } from "./styles";

/**
 * BB's theme variables on the root, as BB 0.51 defines them (checked in a
 * running BB); a chat rule may read these and nothing else.
 */
export const BB_THEME_VARIABLES = [
  "--background",
  "--foreground",
  "--muted",
  "--muted-foreground",
  "--border",
  "--primary",
  "--primary-foreground",
  "--ring",
  "--card",
  "--accent",
  "--radius",
  "--secondary",
  "--input",
  "--shadow-xs",
  "--shadow-lift",
  "--subtle-foreground",
  "--shadow-md",
  "--popover",
  "--state-hover",
  "--border-seam",
  "--font-mono",
  // BB's unread colour: its "New messages" divider is drawn in it.
  "--timeline-accent",
];

interface Rule {
  selector: string;
  /** The at-rule preludes around the rule, outermost first. */
  within: string[];
  body: string;
}

/** The style rules in `css`, with the at-rules they sit in; comments are dropped. */
export function parseRules(css: string): Rule[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules: Rule[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{") {
      const prelude = text.slice(start, index).trim();
      if (prelude.startsWith("@")) {
        stack.push(prelude);
        start = index + 1;
        continue;
      }
      const end = text.indexOf("}", index);
      rules.push({ selector: prelude, within: [...stack], body: text.slice(index + 1, end).trim() });
      index = end;
      start = end + 1;
    } else if (char === "}") {
      stack.pop();
      start = index + 1;
    }
  }
  return rules;
}

const allRules = parseRules(CHAT_CSS);
/** A keyframe's steps read as rules; they are not selectors. */
const inKeyframes = (rule: Rule) => rule.within.some((prelude) => prelude.startsWith("@keyframes"));
const rules = allRules.filter((rule) => !inKeyframes(rule));
const keyframes = allRules.filter(inKeyframes);
const selectors = (rule: Rule) => rule.selector.split(",").map((part) => part.trim());
const ruleFor = (selector: string) => rules.filter((rule) => selectors(rule).includes(selector));
const MOTION = "@media (prefers-reduced-motion: no-preference)";

describe("the chat stylesheet", () => {
  it("has rules, each selector gated on the root attribute and a part's token", () => {
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      for (const selector of selectors(rule)) {
        expect(selector, "gated on a part").toMatch(new RegExp(`^:root\\[${CHAT_ROOT_ATTRIBUTE}~="(\\w+)"\\]`));
        const part = /~="(\w+)"/.exec(selector)![1];
        expect(CHAT_PARTS, selector).toContain(part);
      }
    }
  });

  it("styles every part, and every marker it sets", () => {
    for (const part of CHAT_PARTS) expect(CHAT_CSS, part).toContain(`[${CHAT_ROOT_ATTRIBUTE}~="${part}"]`);
    for (const marker of CHAT_MARKERS) expect(CHAT_CSS, marker.attribute).toContain(`[${marker.attribute}]`);
    for (const attribute of [
      CHAT_STEP_ATTRIBUTE,
      CHAT_DIM_ATTRIBUTE,
      CHAT_LABEL_ATTRIBUTE,
      CHAT_TREE_ATTRIBUTE,
      CHAT_ICON_ATTRIBUTE,
      CHAT_SHINE_ATTRIBUTE,
      CHAT_UNREAD_ATTRIBUTE,
      CHAT_UNREAD_STEP_ATTRIBUTE,
    ]) {
      expect(CHAT_CSS, attribute).toContain(`[${attribute}`);
    }
  });

  it("takes colours only from BB's theme variables", () => {
    const body = rules.map((rule) => rule.body).join("\n");
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(body).not.toMatch(/\b(rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/i);
    for (const [, name] of body.matchAll(/var\((--[\w-]+)/g)) {
      expect([...BB_THEME_VARIABLES, ...(name!.startsWith("--gnx-") ? [name] : [])], name).toContain(name);
    }
  });

  it("runs motion only under prefers-reduced-motion: no-preference", () => {
    for (const rule of rules) {
      if (!/(^|[;\s])(animation|transition)(-[\w-]+)?\s*:/.test(rule.body)) continue;
      expect(rule.within, rule.selector).toContain("@media (prefers-reduced-motion: no-preference)");
    }
  });

  it("with the prompt bar on, paints the empty prompt's hint in BB's subtle foreground at full opacity", () => {
    // BB draws the hint at 70% opacity, which misses 4.5:1 on its own card.
    // jsdom computes no pseudo-element, so this reads the rule; the live
    // check measures the hint's contrast in a browser.
    for (const hint of [".ProseMirror p.is-editor-empty:first-child::before", "textarea::placeholder"]) {
      const rule = rules.find((candidate) => selectors(candidate).some((selector) => selector.endsWith(hint)));
      expect(rule, hint).toBeDefined();
      for (const selector of selectors(rule!)) {
        expect(selector).toMatch(/^:root\[data-gnx-chat~="promptBar"\] \[data-gnx-chat-prompt\] /);
      }
      expect(rule!.body).toMatch(/(^|;)\s*color: var\(--subtle-foreground\);/);
      expect(rule!.body).toMatch(/(^|;)\s*opacity: 1;/);
    }
  });

  it("fills only a hovered message action and a hovered step button in BB's hover colour", () => {
    // jsdom cannot hover, so this reads the rules; the live check measures the
    // fill on a hovered action and step in a browser. A file read is not a
    // button and gets no hover.
    const hovered = rules.filter((rule) => rule.body.includes("background-color: var(--state-hover)"));
    expect(hovered.map((rule) => rule.within)).toEqual([[], []]);
    expect(hovered.flatMap(selectors)).toEqual([
      ':root[data-gnx-chat~="messageActions"] [data-gnx-chat-actions] > button:hover',
      ':root[data-gnx-chat~="workRows"] button[data-gnx-chat-step]:hover',
    ]);
  });

  it("rings a focused step button inside its edge, where a nested list's scroll box would clip a ring outside", () => {
    const rule = rules.find((candidate) => selectors(candidate).includes(':root[data-gnx-chat~="workRows"] button[data-gnx-chat-step]:focus-visible'));
    expect(rule?.body).toMatch(/outline-color: var\(--ring\);/);
    expect(rule?.body).toMatch(/outline-offset: -2px;/);
  });

  it("draws tool chips only for the surface and outline variants, with a fill only on surface", () => {
    // The fade lift, which every header part shares, is checked on its own below.
    const chipRules = rules.filter((rule) => rule.selector.includes('~="toolChips"') && !rule.selector.includes("data-gnx-chat-dim"));
    for (const selector of chipRules.flatMap(selectors)) {
      expect(selector).toMatch(/^:root\[data-gnx-chat~="toolChips"\]\[data-gnx-chat-tool-chips="(surface|outline)"\] \[data-gnx-chat-label\]$/);
    }
    expect(CHAT_CSS).not.toContain('"plain"');
    const filled = chipRules.filter((rule) => /background-color/.test(rule.body));
    expect(filled.flatMap(selectors)).toEqual([':root[data-gnx-chat~="toolChips"][data-gnx-chat-tool-chips="surface"] [data-gnx-chat-label]']);
    expect(filled[0]!.body).toMatch(/background-color: var\(--muted\);/);
    const ringed = chipRules.filter((rule) => rule.body.includes("box-shadow: inset 0 0 0 1px var(--border);"));
    expect(ringed.flatMap(selectors).sort()).toEqual(
      ["outline", "surface"].map((variant) => `:root[data-gnx-chat~="toolChips"][data-gnx-chat-tool-chips="${variant}"] [data-gnx-chat-label]`),
    );
  });

  it("sets in the code font only the labels the markers read as code: a command, file, tool name or link", () => {
    const mono = rules.filter((rule) => rule.body.includes("font-family: var(--font-mono)"));
    expect(mono).toHaveLength(1);
    expect(selectors(mono[0]!)).toEqual([':root[data-gnx-chat~="monoLabels"] [data-gnx-chat-label="code"]']);
  });

  it("lifts BB's fade on a finished header, and its detail's, only under the parts that restyle headers", () => {
    // A connector does not restyle a header, so it leaves BB's fade alone.
    const lifts = rules.filter((rule) => /(^|;)\s*opacity: 1;/.test(rule.body) && rule.selector.includes("data-gnx-chat-dim"));
    expect(lifts).toHaveLength(1);
    expect(lifts[0]!.within).toEqual([]);
    expect(selectors(lifts[0]!).sort()).toEqual(
      ["monoLabels", "toolChips", "workRows"].flatMap((part) => [`:root[data-gnx-chat~="${part}"] [data-gnx-chat-dim]`, `:root[data-gnx-chat~="${part}"] [data-gnx-chat-label]`]).sort(),
    );
    expect(CHAT_CSS).not.toMatch(/treeLines"\][^{]*\[data-gnx-chat-dim\]/);
  });

  it("draws the tree line in BB's own tree-line colour, on a summary's list only", () => {
    const tree = rules.filter((rule) => rule.selector.includes('~="treeLines"'));
    expect(tree.flatMap(selectors)).toEqual([':root[data-gnx-chat~="treeLines"] [data-gnx-chat-tree]']);
    expect(tree[0]!.body).toMatch(/box-shadow: inset 1px 0 0 var\(--border-seam\);/);
  });

  it("names its keyframes and custom properties for the feature, and registers each property it animates", () => {
    const names = [...CHAT_CSS.matchAll(/@keyframes ([\w-]+)/g)].map((match) => match[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^gnx-chat-/);
    const registered = [...CHAT_CSS.matchAll(/@property (--[\w-]+) \{ syntax: "<number>"; inherits: false; initial-value: 0\.15; \}/g)].map((match) => match[1]!);
    for (const step of keyframes) {
      for (const [, property] of step.body.matchAll(/(--[\w-]+):/g)) expect(registered, property).toContain(property);
    }
    expect(registered).toHaveLength(12);
  });

  it("swaps a running step's icon for the loader, drawn in the icon's own colour, and moves it only without reduced motion", () => {
    const loader = ':root[data-gnx-chat~="loader"]';
    expect(ruleFor(`${loader} [data-gnx-chat-icon] > [data-icon]`)[0]?.body).toBe("display: none;");
    const frame = ruleFor(`${loader} [data-gnx-chat-icon]::before`)[0]!;
    expect(frame.within).toEqual([]);
    // The still frame, outside the motion query: a lit diagonal.
    expect(frame.body).toMatch(/--gnx-chat-px-a: 1;/);
    expect(frame.body).toMatch(/width: 14px;\s*height: 14px;/);
    for (const variant of ["drive", "dots", "orbit"]) {
      const paint = ruleFor(`${loader}[data-gnx-chat-loader="${variant}"] [data-gnx-chat-icon]::before`);
      const still = paint.find((rule) => rule.within.length === 0)!;
      expect(still.body.match(/no-repeat/g), variant).toHaveLength(9);
      expect(still.body).toContain("color-mix(in oklch, currentColor");
      expect(still.body, variant).toMatch(variant === "dots" ? /^background:\s+radial-gradient/ : /^background:\s+linear-gradient/);
      const moving = paint.filter((rule) => /animation/.test(rule.body));
      expect(moving.map((rule) => rule.within), variant).toEqual([[MOTION]]);
      expect(moving[0]!.body).toMatch(
        variant === "orbit"
          ? /gnx-chat-orb-7 950ms ease-in-out calc\(var\(--gnx-chat-phase-950, 0ms\) \+ 770ms\) infinite/
          : /gnx-chat-px-d 650ms ease-in-out calc\(var\(--gnx-chat-phase-650, 0ms\) \+ 270ms\) infinite/,
      );
    }
    // BB's icon is the part off: no rule for it.
    expect(CHAT_CSS).not.toContain('loader="bb"');
  });

  it("bands a running step's verb only without reduced motion, clipped to its letters", () => {
    const shine = rules.filter((rule) => rule.selector.includes('~="shimmer"'));
    expect(shine.flatMap(selectors)).toEqual([':root[data-gnx-chat~="shimmer"] [data-gnx-chat-shine]']);
    expect(shine[0]!.within).toEqual([MOTION]);
    expect(shine[0]!.body).toMatch(/mask-image: none;/);
    expect(shine[0]!.body).toMatch(/background-clip: text;/);
    expect(shine[0]!.body).toMatch(/-webkit-text-fill-color: transparent;/);
    expect(shine[0]!.body).toMatch(/linear-gradient\(90deg, var\(--muted-foreground\) 35%, var\(--foreground\) 50%, var\(--muted-foreground\) 65%\)/);
    expect(shine[0]!.body).toMatch(/animation: gnx-chat-shimmer 1400ms linear calc\(var\(--gnx-chat-phase-1400, 0ms\) \+ 0ms\) infinite;/);
  });

  it("gives every animation of the restyle a period from LOADER_PERIODS and a delay from that period's phase property", () => {
    // Each animation in the sheet: name, duration, and the phase property its delay adds.
    const found = [...CHAT_CSS.matchAll(/(gnx-chat-[\w-]+) (\d+)(m?s) [\w-]+ calc\(var\((--gnx-chat-phase-\d+), 0ms\) \+ \d+ms\) infinite/g)];
    const named = [...CHAT_CSS.matchAll(/animation:[^;]*;/g)].flatMap((match) => [...match[0].matchAll(/gnx-chat-[\w-]+(?= \d)/g)].map((name) => name[0]));
    expect(found.length).toBe(named.length);
    expect(found.length).toBeGreaterThan(0);
    const periods = Object.values(LOADER_PERIODS) as number[];
    for (const [, name, duration, unit, property] of found) {
      expect(unit, name).toBe("ms");
      expect(periods, name).toContain(Number(duration));
      expect(property, name).toBe(phaseProperty(Number(duration)));
    }
    // Each period is some animation's.
    expect(new Set(found.map((match) => Number(match[2])))).toEqual(new Set(periods));
    // Drive and dots share the pixels' period; orbit has its own; BB's icon runs none.
    expect(["drive", "dots", "orbit", "bb"].map(loaderPeriod)).toEqual([LOADER_PERIODS.pixels, LOADER_PERIODS.pixels, LOADER_PERIODS.orbit, null]);
  });

  it("folds BB's divider away and puts \"New\" after the step's label, in BB's unread colour and silent to a screen reader", () => {
    const unread = ':root[data-gnx-chat~="unreadMarker"]';
    expect(ruleFor(`${unread} [data-gnx-chat-unread]`)[0]?.body).toMatch(/height: 0;\s*margin-bottom: -8px;\s*overflow: hidden;/);
    expect(ruleFor(`${unread} [data-gnx-chat-unread-step]`)[0]?.body).toMatch(/display: flex;/);
    // The step's button keeps its full width: no rule reaches it.
    const unreadRules = rules.filter((rule) => rule.selector.includes('~="unreadMarker"'));
    expect(unreadRules.flatMap(selectors).filter((selector) => /button|width/.test(selector))).toEqual([]);
    expect(unreadRules.filter((rule) => /(^|[;\s])(min-|max-)?width\s*:/.test(rule.body))).toEqual([]);
    const label = ruleFor(`${unread} [data-gnx-chat-unread-step]::after`)[0]!;
    expect(label.body).toMatch(/content: "New" \/ "";/);
    expect(label.body).toMatch(/color: var\(--timeline-accent\);/);
    // It never hides the divider from the accessibility tree.
    expect(CHAT_CSS).not.toMatch(/\[data-gnx-chat-unread\][^{]*\{[^}]*(display: none|visibility: hidden)/);
  });

  it("does not use :has()", () => {
    expect(CHAT_CSS).not.toContain(":has(");
  });

  it("credits Beautiful UI and ships its licence", () => {
    expect(CHAT_CSS).toContain("Beautiful UI");
    expect(CHAT_CSS).toContain("LICENSE-beautiful-ui");
    const licence = readFileSync(new URL("./LICENSE-beautiful-ui", import.meta.url), "utf8");
    expect(licence).toContain("MIT License");
    expect(licence).toContain("Permission is hereby granted, free of charge");
  });
});

describe("parseRules", () => {
  it("reads rules inside at-rules and drops comments", () => {
    expect(parseRules("/* x { } */ a { color: red; } @media (m) { b { c: d; } } e { f: g; }")).toEqual([
      { selector: "a", within: [], body: "color: red;" },
      { selector: "b", within: ["@media (m)"], body: "c: d;" },
      { selector: "e", within: [], body: "f: g;" },
    ]);
  });
});
