// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ROOT, moduleRefs, resolveLocal, runtimeLocals } from "./imports";

const DIR = mkdtempSync(join(tmpdir(), "imports-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

const FILES: Record<string, string> = {
  "entry.ts": [
    'import { a } from "./a.js";',
    'import type { B } from "./b";',
    'import { type C } from "./c";',
    'export { d } from "./d";',
    'export type { E } from "./e";',
    'import f = require("./f");',
    'const g = () => import("./g");',
    'const m = require("./m");',
    'type H = typeof import("./h");',
    '// import { i } from "./i";',
    'const j = "import(\'./j\')";',
    'import "./dir";',
    'import { k } from "some-package";',
    "export { a, f, g, j, m };",
    "export type { B, C, H };",
  ].join("\n"),
  ...Object.fromEntries(["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "m"].map((name) => [`${name}.ts`, `export const ${name} = 1;`])),
  "dir/index.ts": "export {};",
  "required.ts": 'const m = require("./m");\nexport { m };',
};
for (const [name, text] of Object.entries(FILES)) {
  mkdirSync(join(DIR, name, ".."), { recursive: true });
  writeFileSync(join(DIR, name), text);
}
const ENTRY = join(DIR, "entry.ts");
const local = (name: string) => join(DIR, name);

describe("the shared import reader", () => {
  it("names every module a file references, types included, but not in comments or strings", () => {
    expect(moduleRefs(ENTRY).map((ref) => ref.specifier).sort()).toEqual(["./a.js", "./b", "./c", "./d", "./dir", "./e", "./f", "./g", "./h", "./m", "some-package"]);
  });

  it("resolves each as tsc does: a .js specifier to its source, a directory to its index, a package to null", () => {
    const resolved = Object.fromEntries(moduleRefs(ENTRY).map((ref) => [ref.specifier, ref.local]));
    expect(resolved).toMatchObject({ "./a.js": local("a.ts"), "./dir": local("dir/index.ts"), "./g": local("g.ts"), "some-package": null });
  });

  it("follows what a bundle keeps: static, re-exported, required and dynamically imported modules, not type-only ones", () => {
    expect([...runtimeLocals(ENTRY)].sort()).toEqual(["a.ts", "d.ts", "dir/index.ts", "f.ts", "g.ts", "m.ts"].map(local).sort());
  });

  it("follows a require() call in a file with no import() call", () => {
    expect(runtimeLocals(local("required.ts"))).toEqual([local("m.ts")]);
  });

  it("resolves an installed package to null, not to its file under node_modules", () => {
    const from = join(ROOT, "test/imports.ts");
    expect(resolveLocal(from, "typescript")).toBeNull();
    expect(resolveLocal(from, "./imports")).toBe(join(ROOT, "test/imports.ts"));
  });
});
