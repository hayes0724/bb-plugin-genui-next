import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getConfig } from "@testing-library/dom";
import { describe, expect, it, vi } from "vitest";
import config from "../vitest.config";
import { moduleRefs } from "../test/imports";
import { describeRuntimeCheck } from "./test-limits-runtime";
import {
  ASYNC_UTIL_TIMEOUT_MS,
  INTEGRATION_FILES,
  INTEGRATION_TIMEOUT_MS,
  LIMIT_FIXTURES,
  PROJECT_LIMITS,
  UNIT_TIMEOUT_MS,
  limitError,
  maxWorkersFrom,
} from "../vitest.limits";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git"]);

function testFiles(dir = ROOT): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (SKIP.has(entry.name)) return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return /\.test\.tsx?$/.test(entry.name) ? [relative(ROOT, path)] : [];
  });
}

/**
 * Why a test file belongs in the integration project. Each criterion names
 * the packages and the local modules whose import, direct or through a local
 * module, puts a file there.
 */
interface Criterion {
  packages: RegExp | null;
  locals: ReadonlySet<string>;
}

/** Driving the fake host or the app renderer, or loading a plugin entry: 1–7 s per test under load. */
const DRIVES_HOST: Criterion = {
  packages: /^@get-bb\/plugin-sdk\/testing(\/|$)/,
  locals: new Set(["server.ts", "app.tsx"].map((file) => join(ROOT, file))),
};

/**
 * Reading computed style through the surface reader: jsdom's first
 * getComputedStyle in a file costs about 0.6 s, and over 5 s on a busy host.
 */
const READS_COMPUTED_STYLE: Criterion = {
  packages: null,
  locals: new Set([join(ROOT, "features/contract/surface.ts")]),
};

/**
 * Starting a child process (npm, the plugin build, a tool such as mkfifo):
 * the process start alone can take seconds on a busy host.
 */
const STARTS_PROCESS: Criterion = {
  packages: /^(node:)?child_process$|^execa$|^cross-spawn$/,
  locals: new Set(),
};

/**
 * Whether `file` imports what `criterion` names, itself or through a local
 * module it imports (the migration harness, say). Imports are read with
 * TypeScript's own parser, so commented-out imports do not count and dynamic
 * `import()` calls do; type-only imports count too.
 */
function importsAny(criterion: Criterion, file: string, seen = new Set<string>()): boolean {
  if (seen.has(file)) return false;
  seen.add(file);
  // Each file's references are read once per run (test/imports.ts), so following them again is cheap.
  return moduleRefs(file).some(({ specifier, local }) => {
    if (criterion.packages?.test(specifier) === true) return true;
    return local !== null && (criterion.locals.has(local) || importsAny(criterion, local, seen));
  });
}

const drivesHost = (file: string) => importsAny(DRIVES_HOST, file);
const readsComputedStyle = (file: string) => importsAny(READS_COMPUTED_STYLE, file);
const startsProcess = (file: string) => importsAny(STARTS_PROCESS, file);

/** Test files that meet an integration criterion but are not in the integration project. */
const membershipErrors = (files: readonly string[]) =>
  files.filter((file) => (drivesHost(join(ROOT, file)) || readsComputedStyle(join(ROOT, file)) || startsProcess(join(ROOT, file))) && !INTEGRATION_FILES.includes(file));

type Project = { test: { name: string; include?: string[]; exclude?: string[]; testTimeout?: number; hookTimeout?: number; setupFiles?: string[] } };

describe("test projects", () => {
  const files = testFiles();
  const projects = (config.test?.projects ?? []) as Project[];
  const project = (name: string) => projects.find((candidate) => candidate.test.name === name)!.test;

  it("lists only integration files that exist", () => {
    expect(files).toContain("shell.test.ts");
    for (const file of INTEGRATION_FILES) expect(files, file).toContain(file);
  });

  it("puts every test file that drives a host, loads a plugin entry, renders the app, reads computed style or starts a child process in the integration project", () => {
    expect(membershipErrors(files)).toEqual([]);
    // Criterion 3: the supply-chain checks run npm, and the stage test runs mkfifo.
    expect(startsProcess(join(ROOT, "scripts/supply-chain.test.ts"))).toBe(true);
    expect(startsProcess(join(ROOT, "features/background/stage.test.ts"))).toBe(true);
    expect(startsProcess(join(ROOT, "features/test-limits-fixtures/spawns.fixture.ts"))).toBe(true);
    // Naming child_process in a string is not an import: the telemetry test withholds the module.
    expect(startsProcess(join(ROOT, "features/genui/telemetry.test.ts"))).toBe(false);
    expect(startsProcess(join(ROOT, "features/background/backdrop.test.ts"))).toBe(false);
    // The rule reaches through local modules: the migrations test drives its host through the harness.
    expect(drivesHost(join(ROOT, "features/migrations.test.ts"))).toBe(true);
    // The two criteria are separate: the backdrop test reads computed style and drives no host.
    expect(drivesHost(join(ROOT, "features/background/backdrop.test.ts"))).toBe(false);
    expect(readsComputedStyle(join(ROOT, "features/background/backdrop.test.ts"))).toBe(true);
    expect(readsComputedStyle(join(ROOT, "features/contract/surface.test.ts"))).toBe(true);
    expect(readsComputedStyle(join(ROOT, "features/contract/descriptor.test.ts"))).toBe(false);
  });

  it("flags the fixtures that drive a host, read computed style or start a child process from the unit project, however they import it", () => {
    expect(membershipErrors(LIMIT_FIXTURES)).toEqual([
      "features/test-limits-fixtures/commented.fixture.ts",
      "features/test-limits-fixtures/computed-style.fixture.ts",
      "features/test-limits-fixtures/directory.fixture.ts",
      "features/test-limits-fixtures/js-specifier.fixture.ts",
      "features/test-limits-fixtures/mixed.fixture.ts",
      "features/test-limits-fixtures/spawns.fixture.ts",
    ]);
  });

  it("gives Testing Library's findBy and waitFor the integration wait in the integration project", () => {
    // This file runs in the integration project. findBy and waitFor give up
    // after a wall-clock wait; at the library's 1 s default an upload under
    // load outlasted it.
    expect(getConfig().asyncUtilTimeout).toBe(ASYNC_UTIL_TIMEOUT_MS);
    expect(ASYNC_UTIL_TIMEOUT_MS).toBeGreaterThan(1_000);
    expect(ASYNC_UTIL_TIMEOUT_MS).toBeLessThan(INTEGRATION_TIMEOUT_MS);
  });

  it("gives the integration project 30 s for tests and hooks and leaves the unit project at the defaults", () => {
    expect(projects.map((candidate) => candidate.test.name).sort()).toEqual(["integration", "unit"]);
    expect(project("integration")).toMatchObject({
      include: [...INTEGRATION_FILES],
      testTimeout: INTEGRATION_TIMEOUT_MS,
      hookTimeout: INTEGRATION_TIMEOUT_MS,
    });
    expect(project("unit").exclude).toEqual(expect.arrayContaining([...INTEGRATION_FILES]));
    expect(project("unit").testTimeout).toBeUndefined();
    expect(project("unit").hookTimeout).toBeUndefined();
    expect(PROJECT_LIMITS).toEqual({ integration: 30_000, unit: 5_000 });
    expect(UNIT_TIMEOUT_MS).toBe(5_000);
    for (const name of ["integration", "unit"]) expect(project(name).setupFiles).toEqual(["vitest.setup.ts"]);
  });

  // The setup file's runtime check against the real setup file, here in
  // both directions; features/test-limits-unit.test.ts runs it in the unit
  // project. The check looks only at limits, so it never catches a file in
  // the wrong project: that is the membership test's job, above.
  describeRuntimeCheck("integration", [60_000, UNIT_TIMEOUT_MS]);

  describe("the check itself", () => {
    it("passes each project's own limit, names both limits otherwise, and fails a project the limits do not name", () => {
      const check = (project: string, timeout: number) => limitError({ name: "t", project, timeout });
      expect(check("unit", UNIT_TIMEOUT_MS)).toBeNull();
      expect(check("unit", INTEGRATION_TIMEOUT_MS)).toBe(
        '"t" runs with a 30000 ms limit, but the unit project\'s is 5000 ms. ' +
          "Move the file between projects in vitest.limits.ts instead of setting a limit on the test.",
      );
      expect(check("integration", INTEGRATION_TIMEOUT_MS)).toBeNull();
      // A project the limits do not name fails every test.
      expect(check("other", UNIT_TIMEOUT_MS)).not.toBeNull();
    });
  });
});

/**
 * Each project's maxWorkers as Vitest resolves this config, read in a child
 * process (no test runs) with `env` and the command line's `cli` options.
 */
function resolvedWorkers(env: Record<string, string | undefined>, cli: Record<string, unknown> = {}): Promise<Record<string, number>> {
  const probe = [
    'import { createVitest } from "vitest/node";',
    `const v = await createVitest("test", { config: "vitest.config.ts", run: true, watch: false, ...${JSON.stringify(cli)} });`,
    "console.log(JSON.stringify(Object.fromEntries(v.projects.map((p) => [p.name, p.config.maxWorkers]))));",
    "await v.close();",
  ].join("\n");
  // Nothing of this run's own Vitest (VITEST_MAX_WORKERS would override the config) or worker count.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VITEST") && key !== "HEAVY_MAX_WORKERS"));
  return new Promise((done, fail) => {
    execFile(process.execPath, ["--input-type=module", "-e", probe], { cwd: ROOT, env: { ...clean, ...env }, timeout: 25_000 }, (error, stdout) => {
      if (error) fail(error);
      else done(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}"));
    });
  });
}

describe("the run's worker count (HEAVY_MAX_WORKERS)", () => {
  it("is a worker count or a percentage of the cores; unset or empty keeps Vitest's default; anything else is refused", () => {
    const rows: [string | undefined, number | string | undefined][] = [
      [undefined, undefined],
      ["", undefined],
      ["  ", undefined],
      ["2", 2],
      [" 6 ", 6],
      ["50%", "50%"],
      ["1%", "1%"],
      ["100%", "100%"],
    ];
    for (const [value, expected] of rows) expect(maxWorkersFrom({ HEAVY_MAX_WORKERS: value }), String(value)).toBe(expected);
    for (const value of ["0", "0%", "101%", "-1", "2.5", "50 %", "half", "08", "%"]) {
      expect(() => maxWorkersFrom({ HEAVY_MAX_WORKERS: value }), value).toThrow(
        `HEAVY_MAX_WORKERS must be a worker count or a percentage of the cores (1%–100%), not ${JSON.stringify(value.trim())}`,
      );
    }
  });

  it("vitest.config.ts sets it at the root when given, and leaves maxWorkers out when not", async () => {
    try {
      vi.stubEnv("HEAVY_MAX_WORKERS", "50%");
      vi.resetModules();
      const given = (await import("../vitest.config")).default;
      expect(given.test?.maxWorkers).toBe("50%");
      vi.stubEnv("HEAVY_MAX_WORKERS", undefined);
      vi.resetModules();
      const unset = (await import("../vitest.config")).default;
      expect(unset.test && "maxWorkers" in unset.test).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("Vitest gives both projects the root's count: half the cores at 50%, its default unset, and --maxWorkers still wins", async () => {
    const cores = availableParallelism();
    const [unset, half, cli] = await Promise.all([
      resolvedWorkers({}),
      resolvedWorkers({ HEAVY_MAX_WORKERS: "50%" }),
      resolvedWorkers({ HEAVY_MAX_WORKERS: "50%" }, { maxWorkers: 2 }),
    ]);
    const each = (n: number) => ({ integration: n, unit: n });
    expect(unset).toEqual(each(Math.max(cores - 1, 1)));
    expect(half).toEqual(each(Math.max(1, Math.round(cores / 2))));
    expect(cli).toEqual(each(2));
  });
});
