// The reproducible-build check (reproducible.ts): comparisons with fake builds,
// and the cli build's steps against a throwaway repository with npm and bb
// faked, so neither the registry nor bb is needed.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Unreadable } from "./policy.ts";
import { buildCli, cleanEnv, compareBuilds, realExec, runReproducible, type Exec } from "./reproducible.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "gnx-repro-"));
  dirs.push(dir);
  return dir;
};

const GIT_ENV = { ...cleanEnv(), GIT_AUTHOR_NAME: "Public Person", GIT_AUTHOR_EMAIL: "public.person@example.com", GIT_COMMITTER_NAME: "Public Person", GIT_COMMITTER_EMAIL: "public.person@example.com" };
/** A repository with one commit holding `files`. */
function repoWith(files: Record<string, string>): { dir: string; commit: string } {
  const dir = temp();
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "one");
  return { dir, commit: git("rev-parse", "HEAD") };
}

/** A fake build: writes `files(at, n)` into `at`, then moves it to `save`, as buildCli does. */
const fakeBuild = (files: (at: string, n: number) => Record<string, string>, modes: (n: number) => Record<string, number> = () => ({})) => {
  let n = 0;
  return (at: string, save: string) => {
    n++;
    rmSync(at, { recursive: true, force: true });
    for (const [path, content] of Object.entries(files(at, n))) {
      mkdirSync(join(at, path, ".."), { recursive: true });
      writeFileSync(join(at, path), content);
    }
    for (const [path, mode] of Object.entries(modes(n))) chmodSync(join(at, path), mode);
    mkdirSync(join(save, ".."), { recursive: true });
    execFileSync("mv", [at, save]);
  };
};

describe("comparing two builds", () => {
  let repo = "";
  let commit = "";
  beforeAll(() => {
    ({ dir: repo, commit } = repoWith({ "package.json": "{}" }));
    dirs = dirs.filter((d) => d !== repo);
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("passes two identical builds, with the file count and a stable digest", () => {
    const out = temp();
    const files = () => ({ "package.json": "{}", "dist/app.js": "x" });
    const first = runReproducible({ repo, commit, out, build: fakeBuild(files) });
    expect(first.comparison).toMatchObject({ identical: true, files: 2, differ: [], onlyInA: [], onlyInB: [], mode: [] });
    expect(first.commit).toBe(commit);
    expect(first.builtAt).toBe(join(out, "build"));
    expect(runReproducible({ repo, commit, out, build: fakeBuild(files) }).comparison.digest).toBe(first.comparison.digest);
  });

  it("lists a file whose bytes change between builds, at its first differing byte", () => {
    const report = runReproducible({ repo, commit, out: temp(), build: fakeBuild((_, n) => ({ "dist/app.js": `const built = ${n};` })) });
    expect(report.comparison).toMatchObject({ identical: false, differ: [{ path: "dist/app.js", offset: 14 }] });
  });

  it("lists a file only one build has, and a mode change", () => {
    const extra = runReproducible({ repo, commit, out: temp(), build: fakeBuild((_, n): Record<string, string> => (n === 2 ? { "a.js": "", "b.js": "" } : { "a.js": "" })) });
    expect(extra.comparison).toMatchObject({ identical: false, onlyInA: [], onlyInB: ["b.js"] });
    const modes = runReproducible({ repo, commit, out: temp(), build: fakeBuild(() => ({ "a.sh": "" }), (n) => ({ "a.sh": n === 2 ? 0o755 : 0o644 })) });
    expect(modes.comparison).toMatchObject({ identical: false, mode: [{ path: "a.sh", a: "0644", b: "0755" }] });
  });

  it("reports a file that carries the build path only through the path probe, without failing", () => {
    const report = runReproducible({ repo, commit, out: temp(), build: fakeBuild((at) => ({ "dist/server.js.map": JSON.stringify({ sources: [`stub:${at}/x.js`] }), "dist/server.js": "x" })) });
    expect(report.comparison.identical).toBe(true);
    expect(report.pathDependent).toEqual(["dist/server.js.map"]);
  });

  it("refuses to compare builds made at different paths (the map carries the path)", () => {
    const a = temp();
    const b = temp();
    expect(() => compareBuilds({ dir: a, builtAt: "/x/build" }, { dir: b, builtAt: "/y/build" })).toThrow(/different paths/);
    expect(() => compareBuilds({ dir: a, builtAt: "build" }, { dir: b, builtAt: "build" })).toThrow(/absolute/);
    expect(compareBuilds({ dir: a, builtAt: "/x/build" }, { dir: b, builtAt: "/x/./build" }).identical).toBe(true);
  });

  it("stops on a commit or subdirectory that is not there (exit 2)", () => {
    expect(() => runReproducible({ repo, commit: "0".repeat(40), out: temp(), build: fakeBuild(() => ({})) })).toThrow(Unreadable);
    expect(() => runReproducible({ repo, commit, subdir: "themes/none", out: temp(), build: fakeBuild(() => ({})) })).toThrow(Unreadable);
  });
});

describe("the cli build", () => {
  /** git runs for real; npm and bb are recorded and leave what they would. */
  function recording() {
    const calls: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; npmrc?: boolean }[] = [];
    const exec: Exec = (command, args, options) => {
      if (command === "git") {
        calls.push({ command, args, ...options });
        return realExec(command, args, options);
      }
      if (command === "npm") {
        const root = args[args.indexOf("--prefix") + 1]!;
        calls.push({ command, args, ...options, npmrc: existsSync(join(root, ".npmrc")) });
        mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
        return "";
      }
      calls.push({ command, args, ...options });
      mkdirSync(join(options.cwd!, "dist"), { recursive: true });
      writeFileSync(join(options.cwd!, "dist", "app.js"), "built");
      return "";
    };
    return { calls, exec };
  }

  it("fetches like a managed install, drops .npmrc, installs with the host's npm configuration shut out, and builds", () => {
    const { dir, commit } = repoWith({
      "package.json": JSON.stringify({ name: "p", version: "1.0.0", dependencies: { semver: "7.8.5" } }),
      ".npmrc": "registry=https://registry.example.invalid/\n",
      "server.ts": "export {};\n",
    });
    const work = temp();
    const at = join(work, "build");
    const save = join(work, "a");
    const { calls, exec } = recording();
    process.env.npm_config_registry = "https://registry.example.invalid/";
    process.env.GIT_DIR = "/nonexistent";
    try {
      buildCli({ source: `file://${dir}`, commit, at, save, work: join(work, "w"), exec });
    } finally {
      delete process.env.npm_config_registry;
      delete process.env.GIT_DIR;
    }
    expect(calls.map((c) => [c.command, ...c.args.map((a) => a.replace(work, "<work>"))].join(" "))).toEqual([
      "git init --quiet <work>/build",
      "git -C <work>/build remote add origin file://" + dir,
      `git -C <work>/build fetch --quiet --depth 1 --no-tags origin ${commit}`,
      "git -C <work>/build checkout --quiet --detach FETCH_HEAD",
      "git -C <work>/build rev-parse HEAD",
      expect.stringMatching(/^npm install --prefix <work>\/build --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund --cache <work>\/w\/npm-cache-\w+$/),
      "bb plugin build .",
    ]);
    const npm = calls.find((c) => c.command === "npm")!;
    expect(npm.npmrc).toBe(false);
    expect(npm.env.NPM_CONFIG_USERCONFIG).toMatch(new RegExp(`^${work}/w/npm-config-\\w+/user$`));
    expect(npm.env.NPM_CONFIG_GLOBALCONFIG).toMatch(new RegExp(`^${work}/w/npm-config-\\w+/global$`));
    for (const call of calls) {
      expect(call.env.npm_config_registry).toBeUndefined();
      expect(call.env.GIT_DIR).toBeUndefined();
      expect([call.env.GIT_CONFIG_GLOBAL, call.env.GIT_CONFIG_NOSYSTEM]).toEqual(["/dev/null", "1"]);
    }
    expect(calls.at(-1)!.cwd).toBe(at);
    expect(readdirSync(save).sort()).toEqual(["dist", "node_modules", "package.json", "server.ts"]);
    expect(existsSync(at)).toBe(false);
    expect(readdirSync(join(work, "w"))).toEqual([]);
  });

  it("fetches a subdirectory sparsely, skips npm when nothing is declared, and saves the plugin root", () => {
    const { dir, commit } = repoWith({ "package.json": "{}", "themes/t/package.json": JSON.stringify({ name: "t", version: "1.0.0", devDependencies: { x: "1.0.0" } }), "themes/t/app.tsx": "x\n", "other/big.txt": "x\n" });
    const work = temp();
    const { calls, exec } = recording();
    buildCli({ source: `file://${dir}`, commit, subdir: "themes/t", at: join(work, "build"), save: join(work, "a"), work: join(work, "w"), exec });
    const lines = calls.map((c) => [c.command, ...c.args.map((a) => a.replace(work, "<work>"))].join(" "));
    expect(lines).toContain(`git -C <work>/build fetch --quiet --depth 1 --no-tags --filter=blob:none origin ${commit}`);
    expect(lines).toContain("git -C <work>/build sparse-checkout set --cone themes/t");
    expect(lines.some((l) => l.startsWith("npm"))).toBe(false);
    expect(calls.at(-1)!.cwd).toBe(join(work, "build", "themes", "t"));
    expect(readdirSync(join(work, "a")).sort()).toEqual(["app.tsx", "dist", "package.json"]);
  });
});
