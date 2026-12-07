// The author checks' own rules, as tables: what shared/ may import, what a
// runtime import may be, what palette CSS may contain, and how the vendored
// copies are hashed and written.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assetNotices, assetProblems, cssProblems, firstInstallSentence, GITATTRIBUTES, runtimeProblems, importAllowed, importSpecifiers, MAX_THEME_CSS, runtimeImportProblem, presetAssets, treeFiles, treeHash, vendorInto } from "./author-ci";

const here = dirname(fileURLToPath(import.meta.url));
const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "gnx-author-ci-"));
  temps.push(dir);
  return dir;
};
const write = (dir: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("what shared/ may import", () => {
  const rows: Array<[file: string, specifier: string, allowed: boolean]> = [
    ["install-hook.ts", "./preset-server", true],
    ["install-hook.ts", "../features/theme-sync/server", false],
    ["install-hook.ts", "./nested/thing", false],
    ["install-hook.ts", "../../contract/settings.json", false],
    ["install-hook.ts", "node:crypto", true],
    ["install-hook.ts", "zod", true],
    ["install-hook.ts", "zod/mini", true],
    ["theme-app.tsx", "react", true],
    ["theme-app.tsx", "react/jsx-runtime", true],
    ["theme-app.tsx", "react-dom", false],
    ["theme-app.tsx", "react/jsx-dev-runtime", false],
    ["theme-app.tsx", "@get-bb/plugin-sdk", true],
    ["theme-app.tsx", "@get-bb/plugin-sdk/app", true],
    ["theme-app.tsx", "@get-bb/plugin-sdkx", false],
    ["theme-app.tsx", "@radix-ui/react-slot", false],
    ["theme-app.tsx", "undici", false],
    ["author-ci.ts", "vitest", true],
    ["install-hook.ts", "vitest", false],
    ["theme-app.tsx", "vitest", false],
  ];
  it.each(rows)("%s importing %s: %s", (file, specifier, allowed) => {
    expect(importAllowed(file, specifier, ["zod", "@get-bb/plugin-sdk"])).toBe(allowed);
  });

  it("finds static, side-effect, type-only, re-exported and dynamic imports", () => {
    const source = [
      'import { a } from "./a";',
      'import type { B } from "./b";',
      'import "./c";',
      'export { d } from "./d";',
      'export type { E } from "./e";',
      'const f = await import("./f");',
      "import {\n  g,\n  h,\n} from \"./g\";",
      '// "./not-an-import"',
    ].join("\n");
    expect(importSpecifiers(source).sort()).toEqual(["./a", "./b", "./c", "./d", "./e", "./f", "./g"]);
  });

  it("refuses an import planted into a copy of shared/", () => {
    const copy = temp();
    write(copy, Object.fromEntries(treeFiles(here, (path) => !/\.test\.tsx?$/.test(path)).map((path) => [path, readFileSync(join(here, path), "utf8")])));
    write(copy, { "planted.ts": 'import { readTheme } from "../features/theme-sync/server";\nexport const x = readTheme;\n' });
    const refused = treeFiles(copy).flatMap((file) => importSpecifiers(readFileSync(join(copy, file), "utf8")).filter((specifier) => !importAllowed(file, specifier, ["zod", "@get-bb/plugin-sdk"])).map((specifier) => `${file}: ${specifier}`));
    expect(refused).toEqual(["planted.ts: ../features/theme-sync/server"]);
  });
});

describe("what a runtime entry may import", () => {
  const manifest = { dependencies: { zod: "^4", "@get-bb/plugin-sdk": "0.6.216" }, devDependencies: { vitest: "^4", "@radix-ui/react-slot": "^1" } };
  const rows: Array<[specifier: string, problem: RegExp | null]> = [
    ["./shared/theme-server", null],
    ["node:fs", null],
    ["zod", null],
    ["@get-bb/plugin-sdk/app", null],
    ["react", null],
    ["react/jsx-runtime", null],
    ["vitest", /devDependency/],
    ["@radix-ui/react-slot", /devDependency/],
    ["undici", /not a dependency/],
  ];
  it.each(rows)("%s", (specifier, problem) => {
    const found = runtimeImportProblem(specifier, manifest);
    if (problem === null) expect(found).toBeNull();
    else expect(found).toMatch(problem);
  });
});

describe("palette CSS", () => {
  const both = ":root, .light { --background: #fff; }\n.dark { --background: #000; }\n";
  const rows: Array<[name: string, css: string, problems: string[]]> = [
    ["light and dark", both, []],
    [".light alone covers light", ".light { --a: 1; } .dark { --a: 2; }", []],
    ["no dark block", ":root { --a: 1; }", ["no .dark block"]],
    ["no light block", ".dark { --a: 1; }", ["no :root or .light block"]],
    [".dark inside a longer selector does not count", ":root { --a: 1; } .dark .x { --a: 2; }", ["no .dark block"]],
    ["engine variable", `${both}.dark { --gnx-bg: red; }`, ["references the engine (gnx)"]],
    ["engine attribute", `${both}[data-gnx-chat] .x { color: red; }`, ["references the engine (gnx)"]],
    ["gnx in a comment is fine", `/* not for gnx */\n${both}`, []],
    ["@import", `@import "other.css";\n${both}`, ["uses @import"]],
    ["remote url", `${both}.dark { background: url(https://example.com/a.png); }`, ["loads a remote url()"]],
    ["protocol-relative url", `${both}.dark { background: url("//example.com/a.png"); }`, ["loads a remote url()"]],
    ["data url is fine", `${both}.dark { background: url(data:image/png;base64,AAAA); }`, []],
    ["too long", `${both}/*${"x".repeat(MAX_THEME_CSS)}*/`, [`is ${both.length + MAX_THEME_CSS + 4} characters, over ${MAX_THEME_CSS}`]],
  ];
  it.each(rows)("%s", (_name, css, problems) => {
    expect(cssProblems(css)).toEqual(problems);
  });
});

describe("the tree hash", () => {
  it("covers paths and bytes, sorts by byte order, and ignores what the filter drops", () => {
    const a = temp();
    write(a, { "b.ts": "b", "a/z.ts": "z", "A.ts": "upper" });
    const b = temp();
    write(b, { "A.ts": "upper", "a/z.ts": "z", "b.ts": "b", "b.test.ts": "test" });
    expect(treeFiles(a)).toEqual(["A.ts", "a/z.ts", "b.ts"]);
    expect(treeHash(a)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(treeHash(b)).not.toBe(treeHash(a));
    expect(treeHash(b, (path) => !path.endsWith(".test.ts"))).toBe(treeHash(a));
    write(b, { "b.ts": "B" });
    expect(treeHash(b, (path) => !path.endsWith(".test.ts"))).not.toBe(treeHash(a));
  });

  it("does not let a file's bytes pass for a path boundary", () => {
    const a = temp();
    write(a, { x: "1", y: "" });
    const b = temp();
    write(b, { x: "1\u00001\u0000y" });
    expect(treeHash(a)).not.toBe(treeHash(b));
  });

  it("vendorInto copies contract/ and shared/ without tests and records both hashes", () => {
    const engine = temp();
    write(engine, { "contract/preset.schema.json": "{}", "contract/fixtures/invalid.json": "[]", "shared/a.ts": "export {};", "shared/a.test.ts": "test" });
    const pkg = temp();
    write(pkg, { "shared/stale.ts": "old" });
    vendorInto(pkg, { contract: join(engine, "contract"), shared: join(engine, "shared") });
    expect(treeFiles(join(pkg, "shared"))).toEqual(["a.ts"]);
    expect(treeFiles(join(pkg, "contract"))).toEqual(["fixtures/invalid.json", "preset.schema.json"]);
    expect(JSON.parse(readFileSync(join(pkg, "VENDORED.json"), "utf8"))).toEqual({
      contract: treeHash(join(engine, "contract")),
      shared: treeHash(join(engine, "shared"), (path) => !path.endsWith(".test.ts")),
    });
    expect(readFileSync(join(pkg, ".gitattributes"), "utf8")).toBe(`${GITATTRIBUTES.join("\n")}\n`);
    expect(readFileSync(join(pkg, ".gitignore"), "utf8")).toBe("node_modules/\ndist/\n");
  });
});

describe("the README's asset table", () => {
  it("maps each listed asset to its licence", () => {
    const readme = [
      "| File | What | Licence | Source |",
      "| --- | --- | --- | --- |",
      "| `assets/sample.png` | A generated gradient | CC0-1.0 | Generated by this repository |",
      "| assets/unquoted.png | Not a row | MIT | x |",
    ].join("\n");
    expect([...assetNotices(readme)]).toEqual([["assets/sample.png", "CC0-1.0"]]);
  });

  it("maps a listed URL to its licence too", () => {
    const readme = "| `https://cdn.example/fonts/inter.woff2` | Inter, regular | OFL-1.1 | rsms.me/inter |\n| `ftp://x/y.ttf` | Not https | MIT | x |";
    expect([...assetNotices(readme)]).toEqual([["https://cdn.example/fonts/inter.woff2", "OFL-1.1"]]);
  });
});

describe("the assets a preset names", () => {
  it("lists the clip and every font file, by file or URL, and skips system families", () => {
    const preset = {
      clip: { name: "Still", file: "./assets/still.png" },
      fonts: [
        { family: "Georgia", system: true },
        { family: "Block", files: [{ file: "./assets/fonts/block.ttf", weight: 400, style: "normal" }, { file: "./assets/fonts/block-italic.ttf", weight: 400, style: "italic" }] },
        { family: "Inter", files: [{ url: "https://cdn.example/inter.woff2", weight: "100 900", style: "normal" }] },
      ],
    };
    expect(presetAssets(preset)).toEqual({
      files: ["./assets/still.png", "./assets/fonts/block.ttf", "./assets/fonts/block-italic.ttf"],
      urls: ["https://cdn.example/inter.woff2"],
    });
  });

  it("lists a clip by URL, and nothing for null, omitted or malformed declarations", () => {
    expect(presetAssets({ clip: { name: "Remote", url: "https://cdn.example/clip.mp4" }, fonts: null })).toEqual({ files: [], urls: ["https://cdn.example/clip.mp4"] });
    expect(presetAssets({})).toEqual({ files: [], urls: [] });
    expect(presetAssets({ clip: "x", fonts: [{ family: "F", files: "nope" }, null, { files: [{ file: 3 }] }] })).toEqual({ files: [], urls: [] });
  });
});

describe("a preset's assets against the package and its README", () => {
  const readme = (rows: string[]) => ["| File | What | Licence | Source |", "| --- | --- | --- | --- |", ...rows].join("\n");
  const row = (asset: string, licence = "CC0-1.0") => `| \`${asset}\` | something | ${licence} | original |`;
  const font = (entry: Record<string, string>) => ({ fonts: [{ family: "Block", files: [{ ...entry, weight: 400, style: "normal" }] }] });

  it("passes a font file inside the package with a licence row, and a font URL with one", () => {
    const pkg = temp();
    write(pkg, { "assets/fonts/block.ttf": "font" });
    const listed = readme([row("assets/fonts/block.ttf"), row("https://cdn.example/inter.woff2", "OFL-1.1")]);
    expect(assetProblems(pkg, listed, { block: font({ file: "./assets/fonts/block.ttf" }), inter: font({ url: "https://cdn.example/inter.woff2" }) })).toEqual([]);
  });

  it("reports a font file or URL without a licence, a missing font file, and one outside the package", () => {
    const outer = temp();
    write(outer, { "stolen.ttf": "font" });
    const pkg = join(outer, "pkg");
    write(pkg, { "assets/fonts/block.ttf": "font" });
    expect(
      assetProblems(pkg, readme([]), {
        a: font({ file: "./assets/fonts/block.ttf" }),
        b: font({ url: "https://cdn.example/inter.woff2" }),
        c: font({ file: "./assets/fonts/missing.ttf" }),
        d: font({ file: "../stolen.ttf" }),
      }),
    ).toEqual([
      "presets/a.json: ./assets/fonts/block.ttf has no licence in the README",
      "presets/b.json: https://cdn.example/inter.woff2 has no licence in the README",
      "presets/c.json: ./assets/fonts/missing.ttf names no file in the package",
      "presets/d.json: ../stolen.ttf leaves the package",
    ]);
  });

  it("says a file outside assets/ is not where the README's table can list it", () => {
    const pkg = temp();
    write(pkg, { "fonts/block.ttf": "font" });
    expect(assetProblems(pkg, readme([row("assets/fonts/block.ttf")]), { a: font({ file: "./fonts/block.ttf" }) })).toEqual([
      "presets/a.json: ./fonts/block.ttf is not under assets/, so the README's table cannot list it",
    ]);
  });

  it("judges a symlinked font file by where it leads", () => {
    const outer = temp();
    write(outer, { "elsewhere.ttf": "font" });
    const pkg = join(outer, "pkg");
    write(pkg, { "assets/fonts/real.ttf": "font" });
    symlinkSync(join(pkg, "assets", "fonts", "real.ttf"), join(pkg, "assets", "fonts", "in.ttf"));
    symlinkSync(join(outer, "elsewhere.ttf"), join(pkg, "assets", "fonts", "out.ttf"));
    const listed = readme([row("assets/fonts/in.ttf"), row("assets/fonts/out.ttf")]);
    expect(assetProblems(pkg, listed, { a: font({ file: "./assets/fonts/in.ttf" }), b: font({ file: "./assets/fonts/out.ttf" }) })).toEqual(["presets/b.json: ./assets/fonts/out.ttf leaves the package"]);
  });

  it("skips a palette whose preset is invalid on purpose", () => {
    expect(assetProblems(temp(), readme([]), { bad: font({ file: "./assets/fonts/missing.ttf" }) }, ["bad"])).toEqual([]);
  });
});

describe("the install sentence a listing must carry", () => {
  const themes = [{ id: "sample", name: "Sample" }, { id: "plain" }];
  it.each([
    ["sample", "First install selects Sample."],
    ["plain", "First install selects plain."],
    [null, "Installing it doesn't change your theme."],
    [undefined, "Installing it doesn't change your theme."],
    // The manifest check fails an undeclared palette; the sentence just names it.
    ["undeclared", "First install selects undeclared."],
  ] as const)("firstInstall %s", (firstInstall, sentence) => {
    expect(firstInstallSentence({ bb: { themes }, ...(firstInstall === undefined ? {} : { genuiNext: { firstInstall } }) })).toBe(sentence);
  });
});

describe("runtime imports, followed through a theme's own modules", () => {
  const manifest = { dependencies: { zod: "^4", "@get-bb/plugin-sdk": "0.6.216" }, devDependencies: { vitest: "^5", "left-pad": "^1" }, bb: { server: "./server.ts", app: "./app.tsx" } };

  it("walks relative imports from the entries and reports where a devDependency is reached", () => {
    const pkg = temp();
    write(pkg, {
      "server.ts": 'import { helper } from "./lib/helper";\nimport data from "./lib/data.json" with { type: "json" };\nimport { z } from "zod";\nexport default () => [helper, data, z];\n',
      "app.tsx": 'import { themeApp } from "./shared/theme-app";\nexport default themeApp();\n',
      "lib/helper.ts": 'export { pad as helper } from "./deep";\n',
      "lib/deep/index.ts": 'import pad from "left-pad";\nexport { pad };\n',
      "lib/data.json": "{}",
      "lib/unused.ts": 'import "vitest";\n',
      "shared/theme-app.tsx": 'import { useState } from "react";\nexport const themeApp = () => useState;\n',
      "shared/author-ci.ts": 'import { it } from "vitest";\nexport { it };\n',
    });
    expect(runtimeProblems(pkg, manifest)).toEqual(["lib/deep/index.ts: left-pad is a devDependency, which a Git install leaves out"]);
  });

  it("reports a relative import that leaves the package or names no file", () => {
    const outer = temp();
    write(outer, { "outside.ts": "export const x = 1;\n" });
    const pkg = join(outer, "pkg");
    write(pkg, {
      "server.ts": 'import { x } from "../outside";\nimport { y } from "./missing";\nexport default () => [x, y];\n',
      "app.tsx": "export default null;\n",
    });
    expect(runtimeProblems(pkg, manifest)).toEqual(["server.ts: ../outside leaves the package", "server.ts: ./missing names no file in the package"]);
  });

  it("parses every JavaScript and TypeScript module it reaches, whatever the extension, and require() too", () => {
    const pkg = temp();
    write(pkg, {
      "server.mjs": 'import "./lib/a.js";\nimport "./lib/b";\nimport "./lib/c.cjs";\nimport "./lib/d.mts";\nimport "./lib/style.css";\nimport pad from "left-pad";\nexport default pad;\n',
      "app.tsx": "export default null;\n",
      "lib/a.js": 'import "vitest";\n',
      "lib/b.jsx": 'export { default } from "vitest";\n',
      "lib/c.cjs": 'module.exports = require("left-pad");\n',
      "lib/d.mts": 'export * from "undici";\n',
      "lib/style.css": '@import "left-pad";\n',
    });
    expect(runtimeProblems(pkg, { ...manifest, bb: { server: "./server.mjs", app: "./app.tsx" } })).toEqual([
      "server.mjs: left-pad is a devDependency, which a Git install leaves out",
      "lib/a.js: vitest is a devDependency, which a Git install leaves out",
      "lib/b.jsx: vitest is a devDependency, which a Git install leaves out",
      "lib/c.cjs: left-pad is a devDependency, which a Git install leaves out",
      "lib/d.mts: undici is not a dependency",
    ]);
  });

  it("reads a TypeScript import of ./x.js as its source ./x.ts, when no x.js is there", () => {
    const pkg = temp();
    write(pkg, {
      "server.ts": 'import "./lib/helper.js";\nexport default null;\n',
      "app.tsx": 'import "./view.jsx";\nexport default null;\n',
      "lib/helper.ts": 'import "vitest";\n',
      "view.tsx": 'import "left-pad";\n',
    });
    expect(runtimeProblems(pkg, manifest)).toEqual([
      "lib/helper.ts: vitest is a devDependency, which a Git install leaves out",
      "view.tsx: left-pad is a devDependency, which a Git install leaves out",
    ]);
  });

  it("reports an entry that leaves the package or names no file, instead of throwing", () => {
    const outer = temp();
    write(outer, { "server.ts": "export default null;\n" });
    const pkg = join(outer, "pkg");
    write(pkg, { "app.tsx": "export default null;\n" });
    expect(runtimeProblems(pkg, { ...manifest, bb: { server: "../server.ts", app: "./missing.tsx" } })).toEqual([
      "package.json bb.server: ../server.ts leaves the package",
      "package.json bb.app: ./missing.tsx names no file in the package",
    ]);
  });

  it("with dependencies off, reports only imports that leave the package or name no file", () => {
    const pkg = temp();
    write(pkg, {
      "server.ts": 'import { z } from "zod";\nimport "left-pad";\nimport "./lib/a";\nimport "../outside";\nimport "./missing";\nexport default z;\n',
      "app.tsx": "export default null;\n",
      "lib/a.ts": 'import "vitest";\n',
    });
    expect(runtimeProblems(pkg, manifest, { dependencies: false })).toEqual(["server.ts: ../outside leaves the package", "server.ts: ./missing names no file in the package"]);
  });

  it("follows a symlink inside the package and reports one that leads out of it", () => {
    const outer = temp();
    write(outer, { "outside.ts": 'import "left-pad";\n' });
    const pkg = join(outer, "pkg");
    write(pkg, {
      "server.ts": 'import "./lib/in";\nimport "./lib/out";\nexport default null;\n',
      "app.tsx": "export default null;\n",
      "lib/real.ts": 'import "vitest";\n',
    });
    symlinkSync(join(pkg, "lib", "real.ts"), join(pkg, "lib", "in.ts"));
    symlinkSync(join(outer, "outside.ts"), join(pkg, "lib", "out.ts"));
    expect(runtimeProblems(pkg, manifest)).toEqual([
      "server.ts: ./lib/out leaves the package",
      "lib/real.ts: vitest is a devDependency, which a Git install leaves out",
    ]);
  });
});
