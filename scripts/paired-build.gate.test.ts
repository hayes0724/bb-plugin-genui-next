// Step 2 of `npm run paired-build`: checks and measures the two builds
// paired-build.run.ts left in the output directory, writes result.json and
// summary.md beside them, and fails when GenUI adds more than the budget to
// the shell's raw JS (app.js and chunks). `npm test` skips it
// (GNX_PAIRED_BUILD unset).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_PACKS } from "../features/genui/engine";
import { budget, buildMismatches, jsBytes, measureDist, packSizes, summarize, type PairedResult } from "./paired-build";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUT = resolve(process.env.GNX_PAIRED_OUT ?? join(tmpdir(), "gnx-paired-build"));

/**
 * Strings only GenUI puts in app.js: its settings section and built-in pack
 * (paths, schema, descriptors), the OpenUI runtime, and the fence. Each must
 * be in the GenUI build and none in the shell's.
 */
const GENUI_JS_MARKERS = ["genui.libraries", "genui.components.", "componentStyle", "core/card@1", "@openuidev", "openui-lang", "data-openui-source", "data-gnx-fence-frame"];
/** A Tailwind class used only under features/genui, as app.css writes it. */
const GENUI_CSS_MARKERS = ["bg-muted\\/40"];

const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
const read = (file: string) => readFileSync(join(OUT, file), "utf8");

describe.skipIf(process.env.GNX_PAIRED_BUILD !== "1")("the paired build (run with npm run paired-build)", () => {
  it("built both trees from this checkout's commit, which has no tracked changes", () => {
    for (const file of ["run.json", "shell/dist/app.js", "genui/dist/app.js"]) expect(existsSync(join(OUT, file)), file).toBe(true);
    expect((JSON.parse(read("run.json")) as { revision: string }).revision).toBe(git("rev-parse", "HEAD"));
    expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("left every GenUI marker out of the shell's app.js, and the GenUI build has each", () => {
    const shell = read("shell/dist/app.js");
    const genui = read("genui/dist/app.js");
    expect(GENUI_JS_MARKERS.filter((marker) => shell.includes(marker))).toEqual([]);
    expect(GENUI_JS_MARKERS.filter((marker) => !genui.includes(marker))).toEqual([]);
  });

  it("left GenUI's classes out of the shell's app.css", () => {
    const shell = read("shell/dist/app.css");
    const genui = read("genui/dist/app.css");
    expect(GENUI_CSS_MARKERS.filter((marker) => shell.includes(marker))).toEqual([]);
    expect(GENUI_CSS_MARKERS.filter((marker) => !genui.includes(marker))).toEqual([]);
  });

  it("built both with the same BB and SDK, and keeps GenUI's raw JS delta within the budget", () => {
    const run = JSON.parse(read("run.json")) as { revision: string };
    const shell = measureDist(join(OUT, "shell/dist"));
    const genui = measureDist(join(OUT, "genui/dist"));
    const result: PairedResult & { run: unknown } = {
      revision: run.revision,
      run,
      budget: budget(jsBytes(shell), jsBytes(genui)),
      shell,
      genui,
      packs: packSizes(BUILTIN_PACKS),
      separatePacks: [],
    };
    writeFileSync(join(OUT, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(join(OUT, "summary.md"), summarize(result));
    console.log(summarize(result));
    expect(buildMismatches(shell.meta, genui.meta)).toEqual([]);
    expect(result.budget.pass, `delta ${result.budget.deltaBytes}, headroom ${result.budget.headroomBytes}`).toBe(true);
  });
});
