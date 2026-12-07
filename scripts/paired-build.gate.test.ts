// Step 2 of `npm run paired-build`: checks and measures the two builds
// paired-build.run.ts left in the output directory, writes result.json and
// summary.md beside them, and fails when GenUI adds more than the budget to
// the shell's raw dist/app.js. `npm test` skips it (GNX_PAIRED_BUILD unset).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_PACKS } from "../features/genui/engine";
import { budget, buildMismatches, measureDist, packSizes, summarize, type PairedResult } from "./paired-build";

const OUT = resolve(process.env.GNX_PAIRED_OUT ?? join(tmpdir(), "gnx-paired-build"));
/** Present in every build with GenUI: the fence's measured frame. */
const GENUI_MARKER = "data-gnx-fence-frame";

describe.skipIf(process.env.GNX_PAIRED_BUILD !== "1")("the paired build (run with npm run paired-build)", () => {
  const appJs = (tree: string) => readFileSync(join(OUT, tree, "dist/app.js"), "utf8");

  it("built both trees", () => {
    for (const file of ["run.json", "shell/dist/app.js", "genui/dist/app.js"]) expect(existsSync(join(OUT, file)), file).toBe(true);
  });

  it("left GenUI out of the shell build only", () => {
    expect(appJs("shell")).not.toContain(GENUI_MARKER);
    expect(appJs("genui")).toContain(GENUI_MARKER);
  });

  it("built both with the same BB, SDK and artifact format, and keeps GenUI's raw app.js delta within the budget", () => {
    const run = JSON.parse(readFileSync(join(OUT, "run.json"), "utf8")) as { revision: string };
    const shell = measureDist(join(OUT, "shell/dist"));
    const genui = measureDist(join(OUT, "genui/dist"));
    const result: PairedResult & { run: unknown } = {
      revision: run.revision,
      run,
      budget: budget(shell.appJs.bytes, genui.appJs.bytes),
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
