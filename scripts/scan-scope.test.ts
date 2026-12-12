// What the plugin build's Tailwind scan reads. `bb plugin build .` turns every
// class-like word in every file under the plugin root (dist/ and node_modules/
// aside) into a rule in dist/app.css, and its CSS entry is fixed, so there is
// no @source rule to write. Its scanner honours .ignore, which git does not
// read: that file keeps tests, scripts and fixtures out, so a change to them
// cannot move dist. ripgrep reads .ignore too, and .rgignore lists the same
// paths back in for searches.
//
// - Each .ignore line has a probe: a file only that line covers, holding a
//   word the build gives no rule. A tree copy is built, the probes are added,
//   and it is built again: dist must be byte-identical.
// - The control: the same words in a file the scan reads each give a rule.
// - The build rows run under `npm run build:scan` (GNX_BUILD_SCAN=1) with the
//   bb CLI; `npm test` runs the rows on the two lists only.
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The patterns of an ignore file: its lines without comments and blanks. */
export function patterns(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

/** Each .ignore line's probe: a path only that line covers, and a word the build gives no rule. */
const PROBES: ReadonlyArray<{ line: string; path: string; word: string }> = [
  { line: "/.ignore", path: ".ignore", word: "saturate-150" },
  { line: "/.rgignore", path: ".rgignore", word: "brightness-75" },
  { line: "/test/", path: "test/scan-probe.ts", word: "transform" },
  { line: "/scripts/", path: "scripts/scan-probe.ts", word: "inline-block" },
  { line: "*.test.ts", path: "features/scan-probe.test.ts", word: "skew-x-12" },
  { line: "*.test.tsx", path: "features/scan-probe.test.tsx", word: "skew-y-6" },
  { line: "*.fixture.*", path: "features/scan-probe.fixture.json", word: "hue-rotate-60" },
  { line: "*.fixtures.*", path: "features/scan-probe.fixtures.json", word: "contrast-125" },
  { line: "*fixtures.ts", path: "features/probe-fixtures.ts", word: "grayscale-50" },
  { line: "fixtures/", path: "features/chat/fixtures/scan-probe.html", word: "invert-25" },
  { line: "*-fixtures/", path: "features/probe-fixtures/scan-probe.ts", word: "backdrop-blur-xl" },
  { line: "fixture-*.ts", path: "features/fixture-probe.ts", word: "scale-z-50" },
  { line: "test-*.ts", path: "features/test-probe.ts", word: "mix-blend-hue" },
  { line: "*-test-*.ts", path: "features/probe-test-library.ts", word: "decoration-wavy" },
  { line: "testing/", path: "themes/testing/scan-probe.ts", word: "tracking-tighter" },
];

/** The probe words with a rule in a stylesheet. */
export function wordsWithRules(css: string, words: readonly string[]): string[] {
  return words.filter((word) => new RegExp(`\\.${word}[\\s{,:)]`).test(css));
}

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the scan's ignore lists", () => {
  it("lists in .rgignore every .ignore path but the two lists themselves, each negated", () => {
    const ignored = patterns(read(".ignore")).filter((line) => line !== "/.ignore" && line !== "/.rgignore");
    expect(patterns(read(".rgignore"))).toEqual(ignored.map((line) => `!${line}`));
  });

  it("has one probe for each .ignore line, each with its own word", () => {
    expect(PROBES.map((probe) => probe.line)).toEqual(patterns(read(".ignore")));
    expect(new Set(PROBES.map((probe) => probe.word)).size).toBe(PROBES.length);
  });

  it("finds a word's rule, and not a longer class's", () => {
    expect(wordsWithRules(".a .transform{x:1}", ["transform"])).toEqual(["transform"]);
    expect(wordsWithRules(".a .transform,.b{x:1}", ["transform"])).toEqual(["transform"]);
    expect(wordsWithRules(".transform-gpu{x:1}", ["transform"])).toEqual([]);
  });
});

/** Every file under dist/, by its path there. */
function dist(tree: string): Record<string, string> {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)).map((path) => `${entry.name}/${path}`) : [entry.name]));
  const root = join(tree, "dist");
  return Object.fromEntries(walk(root).sort().map((path) => [path, readFileSync(join(root, path), "latin1")]));
}

const build = (tree: string) => {
  rmSync(join(tree, "dist"), { recursive: true, force: true });
  execFileSync("bb", ["plugin", "build", tree], { stdio: "pipe" });
  return dist(tree);
};

describe.skipIf(process.env.GNX_BUILD_SCAN !== "1")("the plugin build's scan (run with npm run build:scan)", () => {
  let tree = "";
  let before: Record<string, string> = {};

  beforeAll(() => {
    tree = mkdtempSync(join(tmpdir(), "gnx-scan-"));
    const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\0");
    for (const path of files) if (path !== "" && existsSync(join(ROOT, path))) cpSync(join(ROOT, path), join(tree, path));
    symlinkSync(join(ROOT, "node_modules"), join(tree, "node_modules"));
    before = build(tree);
  });

  it("starts from a dist with no rule for any probe word", () => {
    expect(wordsWithRules(before["app.css"] ?? "", PROBES.map((probe) => probe.word))).toEqual([]);
  });

  afterAll(() => {
    if (tree !== "") rmSync(tree, { recursive: true, force: true });
  });

  it("leaves dist byte-identical when a word is added under each .ignore line", () => {
    for (const { path, word } of PROBES) {
      const file = join(tree, path);
      mkdirSync(dirname(file), { recursive: true });
      if (existsSync(file)) appendFileSync(file, `# ${word}\n`);
      else writeFileSync(file, `export const probe = "${word}";\n`);
    }
    const after = build(tree);
    expect(wordsWithRules(after["app.css"] ?? "", PROBES.map((probe) => probe.word))).toEqual([]);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(after).filter((path) => after[path] !== before[path])).toEqual([]);
  });

  it("gives each word a rule from a file the scan reads (the control)", () => {
    const words = PROBES.map((probe) => probe.word);
    writeFileSync(join(tree, "features/scan-probe.ts"), `export const probe = "${words.join(" ")}";\n`);
    expect(wordsWithRules(build(tree)["app.css"] ?? "", words)).toEqual(words);
  });
});
