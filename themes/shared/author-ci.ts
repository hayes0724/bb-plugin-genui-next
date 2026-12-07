// A theme package's author checks, as a Vitest suite builder. The engine
// repository runs them on its template and fixtures; a theme repository runs
// the same vendored copy from its own template.test.ts:
//
//   authorChecks({ packageDir: here, engine: null });
//
// The checks: the vendored contract/ and shared/ match their source (or
// VENDORED.json), shared/ imports only what a copy can resolve, presets pass
// the vendored schema, the manifest names real palettes and runtime
// dependencies, palette CSS stands on its own, the disclosure is there, and
// every asset a preset names is inside the package with a licence.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { firstInstallPalette } from "./install-hook";
import { manifestThemeIds, withoutDefaults } from "./preset-server";

/**
 * In every theme's bb.description and README, with the theme's own sentence
 * about GenUI Next (what its presets add, by name): colours never need it.
 */
export const COLOURS_SENTENCE = "Colours work on their own.";
/** The sentence for a theme that never selects itself. */
export const NO_FIRST_INSTALL_SENTENCE = "Installing it doesn't change your theme.";

/** What the listing says about install: "First install selects <Palette name>." or that it changes nothing. */
export function firstInstallSentence(manifest: unknown): string {
  const palette = firstInstallPalette(manifest);
  if (palette === null) return NO_FIRST_INSTALL_SENTENCE;
  const themes = (manifest as { bb?: { themes?: Array<{ id?: unknown; name?: unknown }> } }).bb?.themes ?? [];
  const name = themes.find((theme) => theme.id === palette)?.name;
  return `First install selects ${typeof name === "string" ? name : palette}.`;
}
/** BB reads at most this much of a palette's CSS. */
export const MAX_THEME_CSS = 256_000;
/** Packages the BB host provides to plugin code: imported, never installed from the package. */
export const HOST_PROVIDED = ["react", "react/jsx-runtime", "@get-bb/plugin-sdk"] as const;
/** The only shared/ file that may import the test runner. */
export const TEST_RUNNER = { file: "author-ci.ts", module: "vitest" } as const;
export const GITATTRIBUTES = ["contract/** -text", "shared/** -text"] as const;
/**
 * The package's .gitignore. npm pack reads it when there is no files field, so
 * it also keeps a build's dist/ (whose source map holds the build's absolute
 * path) out of a published package.
 */
export const GITIGNORE = ["node_modules/", "dist/"] as const;

// ---- Vendoring -------------------------------------------------------------------------------

const isTest = (name: string) => /\.test\.tsx?$/.test(name);

/** Every file under `dir` as a POSIX relative path, sorted by byte order. */
export function treeFiles(dir: string, keep: (path: string) => boolean = () => true): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else {
        const rel = relative(dir, path).split(sep).join("/");
        if (keep(rel)) out.push(rel);
      }
    }
  };
  walk(dir);
  return out.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

/**
 * SHA-256 over the files under `dir`, sorted by POSIX relative path (byte
 * order). Per file: the path, NUL, the byte length in decimal, NUL, the raw
 * bytes. Directories, modes and timestamps don't count.
 */
export function treeHash(dir: string, keep?: (path: string) => boolean): string {
  const hash = createHash("sha256");
  for (const path of treeFiles(dir, keep)) {
    const bytes = readFileSync(join(dir, path));
    hash.update(path).update("\0").update(String(bytes.length)).update("\0").update(bytes);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Where a package's vendored copies come from, inside the engine repository. */
export interface EngineSource {
  /** The engine's contract/ directory. */
  contract: string;
  /** The engine's themes/shared/ directory (its tests are not copied). */
  shared: string;
}

const sourceFilter = (path: string) => !isTest(path);

/** Copies contract/ and shared/ into the package and writes VENDORED.json, .gitattributes and .gitignore. */
export function vendorInto(packageDir: string, engine: EngineSource): void {
  for (const [name, from, keep] of [
    ["contract", engine.contract, () => true],
    ["shared", engine.shared, sourceFilter],
  ] as const) {
    const to = join(packageDir, name);
    rmSync(to, { recursive: true, force: true });
    for (const path of treeFiles(from, keep)) {
      mkdirSync(join(to, path, ".."), { recursive: true });
      cpSync(join(from, path), join(to, path));
    }
  }
  writeFileSync(join(packageDir, "VENDORED.json"), `${JSON.stringify({ contract: treeHash(join(packageDir, "contract")), shared: treeHash(join(packageDir, "shared")) }, null, 2)}\n`);
  writeFileSync(join(packageDir, ".gitattributes"), `${GITATTRIBUTES.join("\n")}\n`);
  writeFileSync(join(packageDir, ".gitignore"), `${GITIGNORE.join("\n")}\n`);
}

// ---- Imports ---------------------------------------------------------------------------------

/** Every module specifier a JS/TS source imports, re-exports or requires, static or dynamic, type-only included. */
export function importSpecifiers(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"'\s]+)["']/g,
    /\bimport\s*["']([^"'\s]+)["']/g,
    /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*["']([^"'\s]+)["']/g,
    /\bimport\s*\(\s*["']([^"'\s]+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"'\s]+)["']\s*\)/g,
  ];
  for (const pattern of patterns) for (const match of source.matchAll(pattern)) found.add(match[1]!);
  return [...found];
}

const packageName = (specifier: string) => (specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0]!);

/**
 * Whether `file` in shared/ may import `specifier`: a sibling in shared/, a
 * node: builtin, a declared dependency, a host-provided package (and its
 * subpaths), or the test runner from author-ci.ts only.
 */
export function importAllowed(file: string, specifier: string, dependencies: readonly string[]): boolean {
  if (specifier.startsWith(".")) return /^\.\/[^/]+$/.test(specifier);
  if (specifier.startsWith("node:")) return true;
  if (specifier === TEST_RUNNER.module || specifier.startsWith(`${TEST_RUNNER.module}/`)) return file === TEST_RUNNER.file;
  return dependencies.includes(packageName(specifier)) || hostProvided(specifier);
}

/** react and react/jsx-runtime exactly; the SDK with any subpath. */
export function hostProvided(specifier: string): boolean {
  return (HOST_PROVIDED as readonly string[]).includes(specifier) || specifier.startsWith("@get-bb/plugin-sdk/");
}

/** A runtime import is fine when it is a declared dependency or host-provided; a devDependency is not installed. */
export function runtimeImportProblem(specifier: string, manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("node:")) return null;
  const name = packageName(specifier);
  if (Object.hasOwn(manifest.dependencies ?? {}, name)) return null;
  if (hostProvided(specifier)) return null;
  return Object.hasOwn(manifest.devDependencies ?? {}, name) ? `${specifier} is a devDependency, which a Git install leaves out` : `${specifier} is not a dependency`;
}

/** The extensions of a JavaScript or TypeScript module, the files the runtime check parses. */
export const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const isModule = (path: string) => MODULE_EXTENSIONS.some((extension) => path.endsWith(extension));
/** A compiled extension a TypeScript import may name for its source, as in `./x.js` for `./x.ts`. */
const SOURCE_FOR: Record<string, readonly string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** A relative import's file: as written, then its TypeScript source, then with a module extension, then as a directory's index. */
function resolveLocal(from: string, specifier: string): string | null {
  const base = join(from, "..", specifier);
  const written = Object.keys(SOURCE_FOR).find((extension) => base.endsWith(extension));
  const candidates = [
    base,
    ...(written === undefined ? [] : SOURCE_FOR[written]!.map((extension) => base.slice(0, -written.length) + extension)),
    ...MODULE_EXTENSIONS.map((extension) => base + extension),
    ...MODULE_EXTENSIONS.map((extension) => join(base, `index${extension}`)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Every runtime import problem in a package: from its server and app entries
 * (and every shared/ module but the test runner), it follows relative imports
 * through the package's own modules, whatever their JS/TS extension, and
 * checks each package import it reaches with runtimeImportProblem. An entry or
 * relative import must name a file inside the package, symlinks resolved.
 * Other files it reaches (CSS, JSON, assets) are not parsed. With
 * `dependencies: false` package imports are not checked, only that the
 * sources stay inside the package (BB's server build refuses a source import
 * from outside the plugin directory, even on a path install).
 */
export function runtimeProblems(
  packageDir: string,
  manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; bb?: { server?: unknown; app?: unknown } },
  { dependencies = true }: { dependencies?: boolean } = {},
): string[] {
  const root = realpathSync(packageDir);
  const queue: string[] = [];
  const problems: string[] = [];
  const name = (file: string) => relative(root, file).split(sep).join("/");
  /** Queues the file `specifier` names from `from`, or reports it under `label`. */
  const follow = (label: string, from: string, specifier: string) => {
    const target = resolveLocal(from, specifier);
    const rel = target === null ? relative(root, join(from, "..", specifier)) : relative(root, realpathSync(target));
    if (rel.startsWith("..") || isAbsolute(rel)) problems.push(`${label}: ${specifier} leaves the package`);
    else if (target === null) problems.push(`${label}: ${specifier} names no file in the package`);
    else queue.push(realpathSync(target));
  };
  for (const key of ["server", "app"] as const) {
    const entry = manifest.bb?.[key];
    if (typeof entry === "string") follow(`package.json bb.${key}`, join(root, "package.json"), entry);
  }
  const shared = join(root, "shared");
  if (existsSync(shared)) for (const file of treeFiles(shared, (path) => sourceFilter(path) && path !== TEST_RUNNER.file && isModule(path))) queue.push(join(shared, file));
  const seen = new Set<string>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!isModule(file)) continue;
    for (const specifier of importSpecifiers(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) {
        follow(name(file), file, specifier);
        continue;
      }
      if (!dependencies) continue;
      const problem = runtimeImportProblem(specifier, manifest);
      if (problem !== null) problems.push(`${name(file)}: ${problem}`);
    }
  }
  return problems;
}

// ---- CSS -------------------------------------------------------------------------------------

/** The problems with one palette's CSS: it must work without the engine. */
export function cssProblems(css: string): string[] {
  const problems: string[] = [];
  const code = css.replace(/\/\*[\s\S]*?\*\//g, "");
  // Each block's selector: the text since the previous brace (linear, no regex backtracking).
  const selectors: string[] = [];
  let start = 0;
  for (let at = 0; at < code.length; at += 1) {
    if (code[at] === "{") selectors.push(code.slice(start, at).trim());
    if (code[at] === "{" || code[at] === "}") start = at + 1;
  }
  const covers = (pattern: RegExp) => selectors.some((selector) => selector.split(",").some((part) => pattern.test(part.trim())));
  if (!covers(/^(:root|\.light)$/)) problems.push("no :root or .light block");
  if (!covers(/^\.dark$/)) problems.push("no .dark block");
  if (/gnx/i.test(code)) problems.push("references the engine (gnx)");
  if (/@import\b/i.test(code)) problems.push("uses @import");
  if (/url\(\s*["']?\s*(https?:)?\/\//i.test(code)) problems.push("loads a remote url()");
  if (css.length > MAX_THEME_CSS) problems.push(`is ${css.length} characters, over ${MAX_THEME_CSS}`);
  return problems;
}

// ---- The suite -------------------------------------------------------------------------------

export interface AuthorCheckOptions {
  packageDir: string;
  /** In the engine repository: where the vendored copies come from. Elsewhere: null (VENDORED.json). */
  engine: EngineSource | null;
  /**
   * The package installs from Git on its own: it names a licence and declares its dependencies (false
   * for in-repo fixtures, which resolve them from the repository's node_modules). Every package vendors
   * contract/ and shared/ either way.
   */
  standalone?: boolean;
  /** Palettes whose preset is deliberately invalid (a test fixture). */
  knownInvalid?: readonly string[];
}

interface Manifest {
  name: string;
  version: string;
  license?: unknown;
  description?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  bb: { description?: string; server?: string; app?: string; themes?: Array<{ id: string; css: string }> };
  genuiNext?: { firstInstall?: unknown };
}

/** A file inside the package (after symlinks), or an error. */
function inside(packageDir: string, location: string): string {
  const root = realpathSync(packageDir);
  const path = realpathSync(join(root, location));
  const rel = relative(root, path);
  if (rel.startsWith("..") || rel.startsWith(sep)) throw new Error(`${location} leaves the package`);
  return path;
}

/**
 * The README's asset table: `| \`assets/…\` | what | licence | source |`, file → licence. A row may
 * name an http(s) URL instead, for an asset a preset fetches from elsewhere.
 */
export function assetNotices(readme: string): Map<string, string> {
  const rows = readme
    .split("\n")
    .map((line) => /^\| `(assets\/[^`]+|https?:\/\/[^`\s]+)` \| [^|]+ \| ([^|]+?) \| ([^|]+?) \|$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  return new Map(rows.map((row) => [row[1]!, row[2]!]));
}

const record = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/**
 * The assets a preset names: its clip and every font file of a family that ships files (a system
 * family names none), each by `file` (inside the package) or `url`. Shapes the schema refuses
 * contribute nothing; the schema check reports them.
 */
export function presetAssets(preset: Record<string, unknown>): { files: string[]; urls: string[] } {
  const files: string[] = [];
  const urls: string[] = [];
  const take = (entry: unknown) => {
    const source = record(entry);
    if (typeof source?.file === "string") files.push(source.file);
    else if (typeof source?.url === "string") urls.push(source.url);
  };
  take(preset.clip);
  for (const family of Array.isArray(preset.fonts) ? preset.fonts : []) {
    const faces = record(family)?.files;
    for (const face of Array.isArray(faces) ? faces : []) take(face);
  }
  return { files, urls };
}

/**
 * Every problem with the assets the presets name (palette id → preset), skipping the palettes in
 * `knownInvalid`: a file must be inside the package (symlinks resolved), exist and sit under assets/
 * (the only files the README's table lists), and every file and URL must have a licence row in the
 * README (assetNotices).
 */
export function assetProblems(packageDir: string, readme: string, presets: Record<string, Record<string, unknown>>, knownInvalid: readonly string[] = []): string[] {
  const root = realpathSync(packageDir);
  const notices = assetNotices(readme);
  const problems: string[] = [];
  for (const [id, preset] of Object.entries(presets)) {
    if (knownInvalid.includes(id)) continue;
    const where = `presets/${id}.json`;
    const { files, urls } = presetAssets(preset);
    for (const file of files) {
      const path = join(root, file);
      const rel = relative(root, existsSync(path) ? realpathSync(path) : path);
      if (rel.startsWith("..") || isAbsolute(rel)) problems.push(`${where}: ${file} leaves the package`);
      else if (!existsSync(path) || !statSync(path).isFile()) problems.push(`${where}: ${file} names no file in the package`);
      else if (!relative(root, path).split(sep).join("/").startsWith("assets/")) problems.push(`${where}: ${file} is not under assets/, so the README's table cannot list it`);
      else if (!notices.get(file.replace(/^\.\//, ""))) problems.push(`${where}: ${file} has no licence in the README`);
    }
    for (const url of urls) if (!notices.get(url)) problems.push(`${where}: ${url} has no licence in the README`);
  }
  return problems;
}

export function authorChecks(options: AuthorCheckOptions): void {
  const { packageDir } = options;
  const standalone = options.standalone ?? true;
  const contractDir = join(packageDir, "contract");
  const sharedDir = join(packageDir, "shared");
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as Manifest;
  const palettes = manifestThemeIds(manifest);
  const readme = readFileSync(join(packageDir, "README.md"), "utf8");
  const presetFiles = existsSync(join(packageDir, "presets")) ? readdirSync(join(packageDir, "presets")).filter((name) => name.endsWith(".json")) : [];
  const presets = Object.fromEntries(presetFiles.map((name) => [name.replace(/\.json$/, ""), JSON.parse(readFileSync(join(packageDir, "presets", name), "utf8")) as Record<string, unknown>]));
  const schema = () => z.fromJSONSchema(withoutDefaults(JSON.parse(readFileSync(join(contractDir, "preset.schema.json"), "utf8"))) as never);

  describe(`theme package ${manifest.name}`, () => {
    describe("vendored copies", () => {
      it("contract/ and shared/ match their source", () => {
        const recorded = JSON.parse(readFileSync(join(packageDir, "VENDORED.json"), "utf8")) as { contract: string; shared: string };
        const actual = { contract: treeHash(contractDir), shared: treeHash(sharedDir) };
        expect(actual, "the copies match VENDORED.json").toEqual(recorded);
        if (options.engine !== null) {
          const source = { contract: treeHash(options.engine.contract), shared: treeHash(options.engine.shared, sourceFilter) };
          expect(actual, "the copies are stale: run `npm run theme-template`").toEqual(source);
        }
      });

      it(".gitattributes keeps the copies' bytes on every checkout", () => {
        const lines = readFileSync(join(packageDir, ".gitattributes"), "utf8").split("\n");
        for (const line of GITATTRIBUTES) expect(lines).toContain(line);
      });

      it(".gitignore keeps dist/ and node_modules/ out of git and out of npm pack", () => {
        const lines = readFileSync(join(packageDir, ".gitignore"), "utf8").split("\n");
        for (const line of GITIGNORE) expect(lines).toContain(line);
      });
    });

    it("its sources import nothing from outside the package, which BB's server build refuses", () => {
      expect(runtimeProblems(packageDir, manifest, { dependencies: false })).toEqual([]);
    });

    it("shared/ imports only siblings, node: builtins, its dependencies and host-provided packages", () => {
      const dependencies = standalone ? Object.keys(manifest.dependencies ?? {}) : ["zod"];
      const refused: string[] = [];
      for (const file of treeFiles(sharedDir, sourceFilter)) {
        if (!isModule(file)) continue;
        for (const specifier of importSpecifiers(readFileSync(join(sharedDir, file), "utf8"))) {
          if (!importAllowed(file, specifier, dependencies)) refused.push(`${file}: ${specifier}`);
        }
      }
      expect(refused).toEqual([]);
    });

    it("every preset passes the vendored schema, under a declared id that matches its themeId", () => {
      const validator = schema();
      for (const [id, preset] of Object.entries(presets)) {
        expect(palettes, `presets/${id}.json is filed under an undeclared id`).toContain(id);
        if (options.knownInvalid?.includes(id)) {
          expect(validator.safeParse(preset).success, `${id} is meant to be invalid`).toBe(false);
          continue;
        }
        const parsed = validator.safeParse(preset);
        expect(parsed.success, `${id}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues[0])}`).toBe(true);
        expect(preset.themeId, `presets/${id}.json names another theme`).toBe(id);
      }
    });

    it("the vendored validator accepts the round-trip fixture and refuses every invalid one", () => {
      const validator = schema();
      expect(validator.safeParse(JSON.parse(readFileSync(join(contractDir, "fixtures/round-trip.json"), "utf8"))).success).toBe(true);
      const cases = JSON.parse(readFileSync(join(contractDir, "fixtures/invalid.json"), "utf8")) as Array<{ preset: unknown }>;
      expect(cases.length).toBeGreaterThan(0);
      for (const entry of cases) expect(validator.safeParse(entry.preset).success, JSON.stringify(entry).slice(0, 200)).toBe(false);
    });

    it("the manifest names a declared first-install palette and a CSS file for every palette", () => {
      const raw = manifest.genuiNext?.firstInstall;
      if (raw !== undefined && raw !== null) {
        expect(firstInstallPalette(manifest), "genuiNext.firstInstall is not a local id").not.toBeNull();
        expect(palettes).toContain(raw);
      }
      expect(palettes.length).toBeGreaterThan(0);
      for (const theme of manifest.bb.themes ?? []) expect(existsSync(inside(packageDir, theme.css)), theme.css).toBe(true);
    });

    if (standalone) {
      it("names a licence and ships its text", () => {
        expect(typeof manifest.license === "string" && manifest.license.trim() !== "" && manifest.license !== "UNLICENSED", "package.json license").toBe(true);
        expect(readdirSync(packageDir).some((name) => /^LICENSE(\.md|\.txt)?$/.test(name)), "LICENSE, LICENSE.md or LICENSE.txt in the package").toBe(true);
      });

      it("declares its runtime dependencies, and imports nothing at runtime that a Git install leaves out", () => {
        expect(Object.keys(manifest.dependencies ?? {})).toEqual(expect.arrayContaining(["zod", "@get-bb/plugin-sdk"]));
        expect(runtimeProblems(packageDir, manifest)).toEqual([]);
      });
    }

    it("every palette's CSS works without the engine", () => {
      for (const theme of manifest.bb.themes ?? []) {
        expect(cssProblems(readFileSync(inside(packageDir, theme.css), "utf8")), theme.css).toEqual([]);
      }
    });

    it("says in its listing and README what installing does, that colours work alone, and what GenUI Next adds", () => {
      const install = firstInstallSentence(manifest);
      for (const [where, text] of [["bb.description", manifest.bb.description ?? ""], ["README.md", readme]] as const) {
        expect(text, `${where} says what installing does`).toContain(install);
        expect(text, `${where} says colours work on their own`).toContain(COLOURS_SENTENCE);
        expect(text, `${where} says what GenUI Next adds`).toMatch(/GenUI Next/);
      }
    });

    it("every asset a preset names (its clip, its font files) is inside the package and listed with a licence", () => {
      expect(assetProblems(packageDir, readme, presets, options.knownInvalid)).toEqual([]);
    });
  });
}
