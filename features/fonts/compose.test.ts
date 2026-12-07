// The overlay's CSS as a pure function of the snapshot and BB's own stacks.
import { describe, expect, it } from "vitest";
import { composeFontCss, stripAliases, type BbStacks } from "./compose";
import { CSS_GENERIC_FAMILIES, genericFamily } from "./format";
import type { RoleFace, RoleResolution } from "./model";

const STACKS: BbStacks = {
  sans: "Inter, system-ui, sans-serif",
  mono: "ui-monospace, Menlo, monospace",
  terminal: '"JetBrainsMono Nerd Font Mono", monospace',
};
const BB: RoleResolution = { kind: "bb" };
const face = (seed: string, weight: string, style: "normal" | "italic" = "normal", format: RoleFace["format"] = "woff2"): RoleFace => ({
  content: `sha256:${seed.repeat(64)}`,
  url: `/api/v1/plugins/genui-next/http/fonts/file?content=sha256:${seed.repeat(64)}`,
  weight,
  style,
  format,
});
const library = (alias: string, faces: RoleFace[]): RoleResolution => ({ kind: "library", family: "Anything", alias, faces });

describe("composeFontCss", () => {
  it("is nothing while the overlay is off, or when every role is BB's", () => {
    const roles = { sans: library("gnx-font-aaaa", [face("a", "400")]), mono: BB, terminal: BB };
    expect(composeFontCss({ enabled: false, roles, stacks: STACKS })).toBeNull();
    expect(composeFontCss({ enabled: true, roles: { sans: BB, mono: BB, terminal: BB }, stacks: STACKS })).toBeNull();
  });

  it("declares each face under its set's alias and puts the alias before BB's stack, important, leaving BB's roles alone", () => {
    const css = composeFontCss({
      enabled: true,
      roles: { sans: BB, mono: library("gnx-font-1111", [face("a", "100 800"), face("b", "400", "italic", "ttf")]), terminal: BB },
      stacks: STACKS,
    });
    expect(css).toEqual({
      faces: [
        `@font-face { font-family: "gnx-font-1111"; src: url("/api/v1/plugins/genui-next/http/fonts/file?content=sha256:${"a".repeat(64)}") format("woff2"); font-weight: 100 800; font-style: normal; font-display: swap; }`,
        `@font-face { font-family: "gnx-font-1111"; src: url("/api/v1/plugins/genui-next/http/fonts/file?content=sha256:${"b".repeat(64)}") format("truetype"); font-weight: 400; font-style: italic; font-display: swap; }`,
      ].join("\n"),
      tokens: `:root { --font-mono: "gnx-font-1111", ui-monospace, Menlo, monospace !important; }`,
    });
  });

  it("names a system family before BB's stack, with no face", () => {
    const css = composeFontCss({ enabled: true, roles: { sans: { kind: "system", family: "Georgia", declared: true }, mono: BB, terminal: BB }, stacks: STACKS });
    expect(css).toEqual({ faces: "", tokens: `:root { --font-sans: "Georgia", Inter, system-ui, sans-serif !important; }` });
  });

  it("writes a CSS generic keyword unquoted, whatever its ASCII case, and quotes every other name", () => {
    const rows: Array<[string, string]> = [
      ["monospace", "monospace"],
      ["Monospace", "monospace"],
      ["UI-MONOSPACE", "ui-monospace"],
      ["sans-serif", "sans-serif"],
      ["system-ui", "system-ui"],
      ["fangsong", "fangsong"],
      ["Monospace Pro", '"Monospace Pro"'],
      ["sans serif", '"sans serif"'],
      ["monospace2", '"monospace2"'],
      ["ui-condensed", '"ui-condensed"'],
      ["inherit", '"inherit"'],
      ["ſerif", '"ſerif"'],
    ];
    for (const [family, written] of rows) {
      const css = composeFontCss({ enabled: true, roles: { sans: BB, mono: { kind: "system", family, declared: false }, terminal: BB }, stacks: STACKS });
      expect(css?.tokens, family).toBe(`:root { --font-mono: ${written}, ui-monospace, Menlo, monospace !important; }`);
    }
    expect(CSS_GENERIC_FAMILIES.map((keyword) => genericFamily(keyword))).toEqual([...CSS_GENERIC_FAMILIES]);
    expect(CSS_GENERIC_FAMILIES).toHaveLength(13);
  });

  it("declares a set two roles share once, and maps each format to its CSS name", () => {
    const shared = library("gnx-font-2222", [face("c", "400", "normal", "otf"), face("d", "700", "normal", "woff")]);
    const css = composeFontCss({ enabled: true, roles: { sans: BB, mono: shared, terminal: shared }, stacks: STACKS })!;
    expect(css.faces.match(/@font-face/g)).toHaveLength(2);
    expect(css.faces).toContain('format("opentype")');
    expect(css.faces).toContain('format("woff")');
    expect(css.tokens).toBe(`:root { --font-mono: "gnx-font-2222", ui-monospace, Menlo, monospace !important; --font-terminal: "gnx-font-2222", "JetBrainsMono Nerd Font Mono", monospace !important; }`);
  });

  it("falls back to a generic family when BB's stack is empty", () => {
    const css = composeFontCss({
      enabled: true,
      roles: { sans: { kind: "system", family: "Georgia", declared: false }, mono: { kind: "system", family: "Menlo", declared: false }, terminal: BB },
      stacks: { sans: "", mono: "  ", terminal: "" },
    });
    expect(css?.tokens).toBe(`:root { --font-sans: "Georgia", sans-serif !important; --font-mono: "Menlo", monospace !important; }`);
  });
});

describe("stripAliases", () => {
  it("drops this overlay's aliases, quoted or not, from a stack read back", () => {
    expect(stripAliases(`"gnx-font-0123456789abcdef", Inter, "Noto Sans", gnx-font-fedcba9876543210, sans-serif`)).toBe(`Inter, "Noto Sans", sans-serif`);
    expect(stripAliases("  ui-monospace, monospace ")).toBe("ui-monospace, monospace");
    expect(stripAliases(`"gnx-font-0123456789abcdef"`)).toBe("");
  });
});
