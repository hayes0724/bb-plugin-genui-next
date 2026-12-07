// The reproducible-build check: two clean builds of one commit, compared file
// by file (path, type, mode, SHA-256). Same contents pass; anything else is
// listed. Nothing is normalised away.
//
// The builder writes the absolute build directory into dist/server.js.map, so
// two builds compare only when they were built at the same absolute path:
// compareBuilds refuses (exit 2) otherwise. In cli mode both builds run at
// <out>/build, one after the other; a third, at another path, only reports
// which files depend on the path. For the managed-install evidence, the runner
// installs the tag twice at one data path and hands both installed roots to
// `compare` (cli.ts) with the path each was built at.
//
// cli mode follows BB's managed Git install, then builds with the CLI:
//   git init; fetch the commit --depth 1 --no-tags (with --filter=blob:none
//   and a cone sparse checkout for a subdirectory); check out FETCH_HEAD;
//   remove .npmrc, .yarnrc and .yarnrc.yml; `npm install --ignore-scripts
//   --omit=dev --omit=optional --no-audit --no-fund` when dependencies or
//   peerDependencies is non-empty; `bb plugin build .`.
// The one known difference from an install: the CLI builds the app with
// hostProvidedZod off and an install with it on. Git and npm run without the
// host's configuration: no global or system git config, an empty npm user and
// global config, a fresh npm cache per build, and no inherited GIT_* or
// npm_config_* variables, so a host setting or a warm cache cannot make two
// builds agree for the wrong reason.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { Unreadable } from "./policy.ts";

export interface Entry {
  readonly type: "file" | "dir" | "symlink" | "other";
  readonly mode: string;
  readonly sha256: string;
  readonly size: number;
}

/** Every entry under `dir` but a top-level node_modules/ and .git, by POSIX path. */
export function treeOf(dir: string): Map<string, Entry> {
  const entries = new Map<string, Entry>();
  const walk = (at: string, rel: string) => {
    for (const name of readdirSync(at).sort()) {
      if (rel === "" && (name === "node_modules" || name === ".git")) continue;
      const path = rel === "" ? name : `${rel}/${name}`;
      const full = join(at, name);
      const stat = lstatSync(full);
      const mode = (stat.mode & 0o7777).toString(8).padStart(4, "0");
      if (stat.isDirectory()) {
        entries.set(path, { type: "dir", mode, sha256: "", size: 0 });
        walk(full, path);
      } else if (stat.isFile()) {
        const bytes = readFileSync(full);
        entries.set(path, { type: "file", mode, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length });
      } else if (stat.isSymbolicLink()) {
        entries.set(path, { type: "symlink", mode, sha256: createHash("sha256").update(readlinkSync(full)).digest("hex"), size: 0 });
      } else entries.set(path, { type: "other", mode, sha256: "", size: 0 });
    }
  };
  walk(dir, "");
  return entries;
}

export interface Comparison {
  readonly identical: boolean;
  readonly files: number;
  /** SHA-256 over the sorted "type mode sha256 path" lines of A, the build's fingerprint. */
  readonly digest: string;
  readonly differ: { path: string; offset: number }[];
  readonly onlyInA: string[];
  readonly onlyInB: string[];
  readonly mode: { path: string; a: string; b: string }[];
}

const firstDifference = (a: Buffer, b: Buffer) => {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
};

/** Two trees compared entry by entry. */
export function compareTrees(a: string, b: string): Comparison {
  const left = treeOf(a);
  const right = treeOf(b);
  const differ: Comparison["differ"] = [];
  const mode: Comparison["mode"] = [];
  for (const [path, entry] of left) {
    const other = right.get(path);
    if (other === undefined) continue;
    if (other.type !== entry.type || other.sha256 !== entry.sha256) {
      const offset = entry.type === "file" && other.type === "file" ? firstDifference(readFileSync(join(a, path)), readFileSync(join(b, path))) : 0;
      differ.push({ path, offset });
    }
    if (other.mode !== entry.mode) mode.push({ path, a: entry.mode, b: other.mode });
  }
  const onlyInA = [...left.keys()].filter((p) => !right.has(p));
  const onlyInB = [...right.keys()].filter((p) => !left.has(p));
  const lines = [...left].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([path, e]) => `${e.type} ${e.mode} ${e.sha256} ${path}`);
  return {
    identical: differ.length === 0 && mode.length === 0 && onlyInA.length === 0 && onlyInB.length === 0,
    files: [...left.values()].filter((e) => e.type === "file").length,
    digest: createHash("sha256").update(lines.join("\n")).digest("hex"),
    differ,
    onlyInA,
    onlyInB,
    mode,
  };
}

export interface Build {
  /** The copy of the build that is compared. */
  readonly dir: string;
  /** The absolute path it was built at. */
  readonly builtAt: string;
}

/** Two builds compared; they must have been built at the same absolute path (the map carries it). */
export function compareBuilds(a: Build, b: Build): Comparison {
  for (const build of [a, b]) if (!isAbsolute(build.builtAt)) throw new Unreadable(`a build path must be absolute: ${build.builtAt}`);
  if (resolve(a.builtAt) !== resolve(b.builtAt)) {
    throw new Unreadable(`the two builds were made at different paths (${a.builtAt}, ${b.builtAt}); the built source map carries the path, so they cannot be compared`);
  }
  return compareTrees(a.dir, b.dir);
}

// ---- cli mode ---------------------------------------------------------------------

export type Exec = (command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) => string;

export const realExec: Exec = (command, args, { cwd, env }) => execFileSync(command, args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });

/** The host environment without any git or npm configuration it could pass on. */
export function cleanEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(from)) if (!/^(GIT_|npm_config_|NPM_CONFIG_|npm_package_|npm_lifecycle_)/i.test(key)) env[key] = value;
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

/** BB installs dependencies only when the manifest declares some (or cannot be read). */
export function declaresInstalledDependencies(root: string): boolean {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  } catch {
    return true;
  }
  if (typeof manifest !== "object" || manifest === null) return true;
  return ["dependencies", "peerDependencies"].some((field) => {
    const value = (manifest as Record<string, unknown>)[field];
    if (value === undefined) return false;
    if (typeof value !== "object" || value === null) return true;
    return Object.keys(value).length > 0;
  });
}

export interface CliBuild {
  /** A URL git can fetch the commit from (file:// for a local repository). */
  readonly source: string;
  /** The full commit id. */
  readonly commit: string;
  readonly subdir?: string;
  /** Where to build (emptied first). */
  readonly at: string;
  /** Where the plugin root is moved once built. */
  readonly save: string;
  /** A directory for the npm config and cache, removed after. */
  readonly work: string;
  readonly exec?: Exec;
}

/** One build as BB's managed Git install fetches and installs it, built by the CLI. */
export function buildCli({ source, commit, subdir, at, save, work, exec = realExec }: CliBuild): void {
  const env = cleanEnv();
  rmSync(at, { recursive: true, force: true });
  rmSync(save, { recursive: true, force: true });
  mkdirSync(at, { recursive: true });
  const git = (...args: string[]) => exec("git", ["-C", at, ...args], { env });
  exec("git", ["init", "--quiet", at], { env });
  git("remote", "add", "origin", source);
  git("fetch", "--quiet", "--depth", "1", "--no-tags", ...(subdir === undefined ? [] : ["--filter=blob:none"]), "origin", commit);
  if (subdir !== undefined) git("sparse-checkout", "set", "--cone", subdir);
  git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  const head = git("rev-parse", "HEAD").trim();
  if (head !== commit) throw new Error(`git resolved ${commit}, but checked out ${head}`);

  const root = subdir === undefined ? at : join(at, subdir);
  for (const name of [".npmrc", ".yarnrc", ".yarnrc.yml"]) rmSync(join(root, name), { force: true });
  if (declaresInstalledDependencies(root)) {
    mkdirSync(work, { recursive: true });
    const config = mkdtempSync(join(work, "npm-config-"));
    const cache = mkdtempSync(join(work, "npm-cache-"));
    writeFileSync(join(config, "user"), "");
    writeFileSync(join(config, "global"), "");
    try {
      exec("npm", ["install", "--prefix", root, "--ignore-scripts", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund", "--cache", cache], {
        env: { ...env, NPM_CONFIG_USERCONFIG: join(config, "user"), NPM_CONFIG_GLOBALCONFIG: join(config, "global") },
      });
    } finally {
      rmSync(config, { recursive: true, force: true });
      rmSync(cache, { recursive: true, force: true });
    }
  }
  exec("bb", ["plugin", "build", "."], { cwd: root, env });
  rmSync(join(at, ".git"), { recursive: true, force: true });
  mkdirSync(resolve(save, ".."), { recursive: true });
  renameSync(root, save);
  rmSync(at, { recursive: true, force: true });
}

export interface ReproducibleOptions {
  readonly repo: string;
  readonly commit: string;
  readonly subdir?: string;
  /** Emptied first; holds build/, a/, b/, c/ and elsewhere/. */
  readonly out: string;
  /** One build at `at`, its plugin root moved to `save`; default buildCli from `repo`. */
  readonly build?: (at: string, save: string, commit: string) => void;
  readonly exec?: Exec;
}

export interface ReproducibleReport {
  readonly commit: string;
  readonly builtAt: string;
  readonly comparison: Comparison;
  /** Files that differ when built at another path (reported, never failing). */
  readonly pathDependent: string[];
  readonly versions: Record<string, string>;
}

/** The full commit id, and the subdirectory checked at that commit; Unreadable when either is missing. */
export function resolveCommit(repo: string, commit: string, subdir?: string, exec: Exec = realExec): string {
  const env = cleanEnv();
  let full: string;
  try {
    full = exec("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`], { env }).trim();
  } catch {
    throw new Unreadable(`${commit} is not a commit in ${repo}`);
  }
  if (subdir !== undefined) {
    try {
      exec("git", ["-C", repo, "cat-file", "-e", `${full}:${subdir}`], { env });
    } catch {
      throw new Unreadable(`${subdir} is not in ${commit}`);
    }
  }
  return full;
}

export function runReproducible(options: ReproducibleOptions): ReproducibleReport {
  const exec = options.exec ?? realExec;
  const commit = resolveCommit(options.repo, options.commit, options.subdir, exec);
  const out = resolve(options.out);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const build =
    options.build ??
    ((at: string, save: string, full: string) => buildCli({ source: `file://${resolve(options.repo)}`, commit: full, subdir: options.subdir, at, save, work: join(out, "work"), exec }));
  const builtAt = join(out, "build");
  build(builtAt, join(out, "a"), commit);
  build(builtAt, join(out, "b"), commit);
  const elsewhere = join(out, "elsewhere", "build");
  build(elsewhere, join(out, "c"), commit);
  const comparison = compareBuilds({ dir: join(out, "a"), builtAt }, { dir: join(out, "b"), builtAt });
  const probe = compareTrees(join(out, "a"), join(out, "c"));
  const versions: Record<string, string> = { node: process.version };
  for (const [name, command, args] of [["npm", "npm", ["--version"]], ["bb", "bb", ["--version"]], ["git", "git", ["--version"]]] as const) {
    try {
      versions[name] = exec(command, [...args], { env: cleanEnv() }).trim();
    } catch {
      versions[name] = "unavailable";
    }
  }
  return { commit, builtAt, comparison, pathDependent: [...probe.differ.map((d) => d.path), ...probe.onlyInA, ...probe.onlyInB], versions };
}

/** Whether a directory exists, for the CLI's argument checks. */
export const isDirectory = (path: string) => existsSync(path) && lstatSync(path).isDirectory();
