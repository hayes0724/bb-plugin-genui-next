// @vitest-environment node
//
// A test file that loads the plugin's modules afresh in its rows
// (vi.resetModules) and reaches the window fence memory at runtime gets a new
// memory with each load, and each has its own flush timer. One left running
// after its row writes into a later row's storage. clearAll does not stop
// it, because sent answers keep their pending flush. Such a file goes through
// features/genui/fence/fence-memory.fixture.ts: a loader calls
// loadedFenceMemory, and an afterEach calls releaseFenceMemories, which
// disposes every memory loaded since.
//
// A file with one module graph has one memory for the whole file, which its
// worker ends; it is not checked. The fixtures in memory-release-fixtures/
// are the negative cases and a control.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ROOT, runtimeLocals } from "../../../test/imports";

const MEMORY = join(ROOT, "features/genui/fence/fence-memory.ts");
const SKIP = new Set(["node_modules", "dist", ".git"]);
const FIXTURES = ["clears-only", "released-in-row", "untracked", "one-graph"].map((name) => `features/genui/fence/memory-release-fixtures/${name}.fixture.ts`);

function testFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return /\.test\.tsx?$/.test(entry.name) ? [relative(ROOT, path)] : [];
  });
}

/** Whether a bundle built from `file` loads the fence memory: its runtime references followed, type-only ones erased. */
function reachesMemory(file: string): boolean {
  const seen = new Set<string>();
  const queue = [file];
  while (queue.length > 0) {
    const next = queue.pop()!;
    if (next === MEMORY) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...runtimeLocals(next));
  }
  return false;
}

/** Every call under `node`, by callee: `name` or `object.name`. */
function calls(node: ts.Node): ts.CallExpression[] {
  const found: ts.CallExpression[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isCallExpression(child)) found.push(child);
    child.forEachChild(visit);
  };
  visit(node);
  return found;
}
const callee = (call: ts.CallExpression) => {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return `${e.expression.text}.${e.name.text}`;
  return null;
};

/** Whether `file` loads the plugin's modules afresh in its rows and reaches the fence memory, with its calls when it does. */
function loadsAfresh(file: string): ts.CallExpression[] | null {
  const path = join(ROOT, file);
  const text = readFileSync(path, "utf8");
  // Cheap first: only a file that resets its modules is parsed and followed.
  if (!text.includes("resetModules")) return null;
  const all = calls(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  return all.some((call) => callee(call) === "vi.resetModules") && reachesMemory(path) ? all : null;
}

/** What `file` misses, if it loads the fence memory afresh in its rows; empty otherwise. */
function missing(file: string): string[] {
  const all = loadsAfresh(file);
  if (all === null) return [];
  const problems: string[] = [];
  if (!all.some((call) => callee(call) === "loadedFenceMemory")) problems.push("no loader calls loadedFenceMemory");
  const teardowns = all.filter((call) => callee(call) === "afterEach");
  if (!teardowns.some((teardown) => calls(teardown).some((call) => call !== teardown && callee(call) === "releaseFenceMemories"))) {
    problems.push("no afterEach calls releaseFenceMemories");
  }
  return problems;
}

const findings = (files: readonly string[]) => files.flatMap((file) => missing(file).map((problem) => `${file}: ${problem}`));

describe("the fence memories a test file loads afresh", () => {
  it("are each released after the row, through the fixture, in every test file", () => {
    const files = testFiles();
    expect(findings(files)).toEqual([]);
    // The check sees the files it guards.
    const guarded = files.filter((file) => loadsAfresh(file) !== null);
    expect(guarded).toEqual(expect.arrayContaining(["answers", "fence", "fence-listeners", "fence-reactive", "fence-replay", "recipe", "report-replay"].map((name) => `features/genui/fence/${name}.test.tsx`)));
    // It follows runtime references through local modules: the app reaches the memory, the config does not.
    expect(reachesMemory(join(ROOT, "app.tsx"))).toBe(true);
    expect(loadsAfresh("features/test-limits.test.ts")).toBeNull();
  });

  it("flags a file that clears without disposing, releases outside an afterEach, or never registers its memory, and passes one graph per file", () => {
    expect(findings(FIXTURES)).toEqual([
      "features/genui/fence/memory-release-fixtures/clears-only.fixture.ts: no loader calls loadedFenceMemory",
      "features/genui/fence/memory-release-fixtures/clears-only.fixture.ts: no afterEach calls releaseFenceMemories",
      "features/genui/fence/memory-release-fixtures/released-in-row.fixture.ts: no afterEach calls releaseFenceMemories",
      "features/genui/fence/memory-release-fixtures/untracked.fixture.ts: no loader calls loadedFenceMemory",
    ]);
  });
});
