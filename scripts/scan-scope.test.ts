// What the plugin build's Tailwind scan reads. `bb plugin build .` turns every
// class-like word in every file under the plugin root (dist/ and node_modules/
// aside) into a rule in dist/app.css, and its CSS entry is fixed, so there is
// no @source rule to write. Its scanner honours .ignore, which git does not
// read: that file leaves out everything at the top level, puts back where the
// app's and the server's imports live, and leaves out the tests, fixtures, test
// helpers and docs there. The scan then reads exactly the files the app and the
// server import (two rows hold it to that, both ways), so a test, fixture,
// script, doc or new path cannot move dist. ripgrep reads .ignore too, and
// .rgignore puts back what git sees.
//
// - Each .ignore line has a probe: a file it decides, holding a word the build
//   gives no rule yet. A tree copy is built; the probes the lines leave out are
//   added and it is built again, and dist must be byte-identical. Then the
//   probes the lines put back are added, and the left-out words go in a file
//   the scan reads (the control): every word must now have a rule, which also
//   shows the scanner honours .ignore's negated lines.
// - The build rows run under `npm run build:scan` (GNX_BUILD_SCAN=1) with the
//   bb CLI; `npm test` runs the rows on the two lists.
import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The patterns of an ignore file: its lines without comments and blanks. */
export function patterns(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

/**
 * The probes: for each .ignore line, a file it decides (and no later line overrides) and a word no
 * file has. A line starting with "!" puts its probe back in the scan; every other line leaves it out.
 * A probe in a file that exists is a comment line appended to it, or in package.json a field.
 */
const PROBES: ReadonlyArray<{ line: string; path: string; word: string }> = [
  // What the top-level line leaves out: tests, scripts, docs, a new folder, a root file, the two lists.
  { line: "/*", path: "test/scan-probe.ts", word: "transform" },
  { line: "/*", path: "scripts/scan-probe.ts", word: "inline-block" },
  { line: "/*", path: "docs/scan-probe.md", word: "backdrop-sepia" },
  { line: "/*", path: "scan-probe/notes.ts", word: "skew-y-12" },
  { line: "/*", path: "SCAN-PROBE.md", word: "hue-rotate-15" },
  { line: "/*", path: ".ignore", word: "scale-x-75" },
  { line: "/*", path: ".rgignore", word: "backdrop-invert" },
  // The app's and the server's source, put back.
  { line: "!/app.tsx", path: "app.tsx", word: "saturate-150" },
  { line: "!/server.ts", path: "server.ts", word: "brightness-75" },
  { line: "!/package.json", path: "package.json", word: "rotate-y-12" },
  { line: "!/components/", path: "components/scan-probe.ts", word: "sepia-50" },
  { line: "!/features/", path: "features/scan-probe.ts", word: "rotate-x-45" },
  { line: "!/lib/", path: "lib/scan-probe.ts", word: "columns-7" },
  // Tests, fixtures and test helpers inside it, left out.
  { line: "*.test.ts", path: "features/scan-probe.test.ts", word: "skew-x-12" },
  { line: "*.test.tsx", path: "features/scan-probe.test.tsx", word: "skew-y-6" },
  { line: "*.fixture.*", path: "features/scan-probe.fixture.json", word: "hue-rotate-60" },
  { line: "*.fixtures.*", path: "features/scan-probe.fixtures.json", word: "contrast-125" },
  { line: "*fixtures.ts", path: "features/probe-fixtures.ts", word: "grayscale-50" },
  { line: "fixtures/", path: "features/chat/fixtures/scan-probe.html", word: "invert-25" },
  { line: "*-fixtures/", path: "features/probe-fixtures/scan-probe.ts", word: "backdrop-blur-xl" },
  { line: "fixture-*.ts", path: "features/fixture-probe.ts", word: "scale-z-50" },
  { line: "test-*.ts", path: "features/test-probe.ts", word: "mix-blend-hue" },
  { line: "*-test-*.ts", path: "lib/probe-test-library.ts", word: "decoration-wavy" },
  { line: "testing/", path: "components/testing/scan-probe.ts", word: "tracking-tighter" },
  { line: "*harness.ts", path: "features/scan-probe-harness.ts", word: "backdrop-hue-rotate-15" },
  { line: "*.generator.ts", path: "features/scan-probe.generator.ts", word: "backdrop-contrast-125" },
  { line: "*.md", path: "features/genui/README.md", word: "backdrop-grayscale-50" },
  { line: "LICENSE*", path: "features/chat/LICENSE-beautiful-ui", word: "backdrop-saturate-150" },
  { line: "/features/contract/examples/", path: "features/contract/examples/scan-probe.json", word: "backdrop-brightness-75" },
  { line: "/features/contract/round-trip.ts", path: "features/contract/round-trip.ts", word: "backdrop-opacity-50" },
  { line: "/features/contract/surface.ts", path: "features/contract/surface.ts", word: "skew-x-6" },
];
const OUT = PROBES.filter((probe) => !probe.line.startsWith("!"));
const READ = PROBES.filter((probe) => probe.line.startsWith("!"));
const words = (probes: ReadonlyArray<{ word: string }>) => probes.map((probe) => probe.word);

/** The probe words with a rule in a stylesheet. */
export function wordsWithRules(css: string, list: readonly string[]): string[] {
  return list.filter((word) => new RegExp(`\\.${word}[\\s{,:)]`).test(css));
}

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function hasRipgrep(): boolean {
  try {
    execFileSync("rg", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** A glob of .ignore's as a regular expression: `*` is any run within one path segment. */
const globPattern = (glob: string) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);

/**
 * Whether .ignore's `lines` leave `path` (from the root, with "/") out of the scan, by gitignore's
 * rules: the last line matching a path decides it, a path under a left-out directory is out, a line
 * ending in "/" matches directories only, and a line with a "/" before its end is matched from the
 * root where any other is matched against the path's last segment.
 */
export function leftOut(lines: readonly string[], path: string): boolean {
  const parts = path.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const isDirectory = depth < parts.length;
    let out = false;
    for (const line of lines) {
      const negated = line.startsWith("!");
      let glob = negated ? line.slice(1) : line;
      const directoryOnly = glob.endsWith("/");
      if (directoryOnly) glob = glob.slice(0, -1);
      if (directoryOnly && !isDirectory) continue;
      const anchored = glob.includes("/");
      if (glob.startsWith("/")) glob = glob.slice(1);
      if (globPattern(glob).test(anchored ? parts.slice(0, depth).join("/") : parts[depth - 1]!)) out = !negated;
    }
    if (out) return true;
  }
  return false;
}

/** The repository's own files the app and the server import (source and JSON), from app.tsx and server.ts, through tsconfig's resolution. */
function shippedSource(): string[] {
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile).config, ts.sys, ROOT);
  const seen = new Set<string>();
  const queue = [join(ROOT, "app.tsx"), join(ROOT, "server.ts")];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.[jt]sx?$/.test(file)) continue;
    for (const { fileName } of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
      const resolved = ts.resolveModuleName(fileName, file, config.options, ts.sys).resolvedModule?.resolvedFileName;
      if (resolved !== undefined && resolved.startsWith(ROOT) && !resolved.includes("/node_modules/") && !resolved.endsWith(".d.ts")) queue.push(resolved);
    }
  }
  return [...seen].map((file) => file.slice(ROOT.length)).sort();
}

describe("the scan's ignore lists", () => {
  it("has .rgignore put back every top-level path, leave out what .gitignore does and .git, then put back each other .ignore line", () => {
    const inside = patterns(read(".ignore")).filter((line) => line !== "/*" && !line.startsWith("!"));
    expect(patterns(read(".rgignore"))).toEqual(["!/*", ...patterns(read(".gitignore")), "/.git", ...inside.map((line) => `!${line}`)]);
  });

  it("has a probe for each .ignore line and none for a line it lacks, each with its own word", () => {
    expect([...new Set(PROBES.map((probe) => probe.line))]).toEqual(patterns(read(".ignore")));
    expect(new Set(words(PROBES)).size).toBe(PROBES.length);
  });

  it("reads every file the app and the server import, and its lines put back only their top-level paths", () => {
    const lines = patterns(read(".ignore"));
    const shipped = shippedSource();
    expect(shipped).toContain("features/chat/markers.ts");
    expect(shipped).toContain("package.json");
    expect(shipped.filter((path) => leftOut(lines, path))).toEqual([]);
    const tops = [...new Set(shipped.map((path) => (path.includes("/") ? `/${path.split("/")[0]}/` : `/${path}`)))].sort();
    expect(lines.filter((line) => line.startsWith("!")).map((line) => line.slice(1)).sort()).toEqual(tops);
  });

  it("reads nothing else: every file it reads is one the app or the server imports", () => {
    const lines = patterns(read(".ignore"));
    const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter((path) => path !== "" && existsSync(join(ROOT, path)));
    const shipped = new Set(shippedSource());
    expect(files.filter((path) => !leftOut(lines, path) && !shipped.has(path))).toEqual([]);
  });

  it("reads gitignore's rules as the build's scanner does on each probe (the build rows show the scanner's side)", () => {
    const lines = patterns(read(".ignore"));
    expect(OUT.filter((probe) => !leftOut(lines, probe.path)).map((probe) => probe.path)).toEqual([]);
    expect(READ.filter((probe) => leftOut(lines, probe.path)).map((probe) => probe.path)).toEqual([]);
    // A path under a left-out directory stays out, whatever a later line says of the path itself.
    expect(leftOut(["/*", "!*.ts"], "docs/a.ts")).toBe(true);
    expect(leftOut(["/*", "!/docs/"], "docs/a.ts")).toBe(false);
    expect(leftOut(["fixtures/"], "features/fixtures")).toBe(false);
    // A line with a "/" inside is matched from the root, as one with a leading "/".
    expect(leftOut(["/features/a/"], "features/a/b.ts")).toBe(true);
    expect(leftOut(["features/a.ts"], "features/a.ts")).toBe(true);
    expect(leftOut(["features/a.ts"], "lib/features/a.ts")).toBe(false);
  });

  // In a copy of the tracked files, outside git: what the checkout's own excludes (.git/info/exclude,
  // the user's global excludes) hide differs between checkouts, and ripgrep's config file is the user's.
  // Ignore files above the copy, and a repository the temp directory sits in, do not count either.
  it.skipIf(!hasRipgrep())("lets ripgrep list every tracked file, as .rgignore puts back what .ignore leaves out", () => {
    const tracked = execFileSync("git", ["ls-files", "-z", "--cached"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter((path) => path !== "" && existsSync(join(ROOT, path))).sort();
    const copy = mkdtempSync(join(tmpdir(), "gnx-rg-"));
    try {
      for (const path of tracked) cpSync(join(ROOT, path), join(copy, path));
      const listed = execFileSync("rg", ["--no-config", "--no-ignore-parent", "--no-ignore-vcs", "--files", "--hidden"], { cwd: copy, encoding: "utf8", maxBuffer: 1 << 24 }).split("\n").filter((path) => path !== "").sort();
      expect(listed).toEqual(tracked);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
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

  afterAll(() => {
    if (tree !== "") rmSync(tree, { recursive: true, force: true });
  });

  const add = (probes: ReadonlyArray<{ path: string; word: string }>) => {
    for (const { path, word } of probes) {
      const file = join(tree, path);
      mkdirSync(dirname(file), { recursive: true });
      if (path === "package.json") writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), scanProbe: word }, null, 2));
      else if (existsSync(file)) appendFileSync(file, `${/\.tsx?$/.test(path) ? "//" : "#"} ${word}\n`);
      else writeFileSync(file, `export const probe = "${word}";\n`);
    }
  };

  it("starts from a dist with no rule for any probe word", () => {
    expect(wordsWithRules(before["app.css"] ?? "", words(PROBES))).toEqual([]);
  });

  it("leaves dist byte-identical when a word is added in each place the lines leave out", () => {
    add(OUT);
    const after = build(tree);
    expect(wordsWithRules(after["app.css"] ?? "", words(OUT))).toEqual([]);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    expect(Object.keys(after).filter((path) => after[path] !== before[path])).toEqual([]);
  });

  it("gives a rule to each word in a place the lines put back, and to each left-out word in a file the scan reads (the control)", () => {
    add(READ);
    writeFileSync(join(tree, "features/scan-control.ts"), `export const probe = "${words(OUT).join(" ")}";\n`);
    expect(wordsWithRules(build(tree)["app.css"] ?? "", words(PROBES))).toEqual(words(PROBES));
  });
});
