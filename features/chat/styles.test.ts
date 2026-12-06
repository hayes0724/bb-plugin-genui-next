// The chat stylesheet's rules, checked on its text: every rule is gated on the
// feature's root attribute and keyed to a part, colours come only from BB's
// theme variables, motion only runs when the reader has not asked for less,
// and the port is credited with its licence.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHAT_MARKERS, CHAT_ROOT_ATTRIBUTE } from "./markers";
import { CHAT_PARTS } from "./model";
import { CHAT_CSS } from "./styles";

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

const rules = parseRules(CHAT_CSS);
const selectors = (rule: Rule) => rule.selector.split(",").map((part) => part.trim());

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

  it("with message actions on, fills a hovered action in BB's hover colour, and only an action", () => {
    // jsdom cannot hover, so this reads the rule; the live check measures the
    // fill on a hovered action in a browser.
    const hovered = rules.filter((rule) => rule.body.includes("background-color: var(--state-hover)"));
    expect(hovered).toHaveLength(1);
    expect(hovered[0].within).toEqual([]);
    expect(selectors(hovered[0])).toEqual([':root[data-gnx-chat~="messageActions"] [data-gnx-chat-actions] > button:hover']);
    expect(hovered[0].body).toMatch(/(^|;)\s*background-color: var\(--state-hover\);/);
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
