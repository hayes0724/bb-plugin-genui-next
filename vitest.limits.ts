// Which test files run with which time limit. Read by vitest.config.ts, the
// setup file, and features/test-limits.test.ts.

/** Vitest's default, which unit tests keep. */
export const UNIT_TIMEOUT_MS = 5_000;

/**
 * The limit for tests and hooks in the integration project. These load a
 * plugin entry, drive a fake host, render the app or read computed style, and
 * take 1–7 s on a busy shared host. 30 s is four times the slowest seen under
 * heavy load, and a test that hangs still fails.
 */
export const INTEGRATION_TIMEOUT_MS = 30_000;

/**
 * How long Testing Library's findBy and waitFor wait in the integration
 * project before they fail with the DOM they saw. They count wall-clock time
 * while React renders between RPC answers, and at the library's 1 s default
 * a busy host outlasted them (an editor upload still in progress). 10 s
 * leaves room inside the 30 s test limit for the failure to name what was
 * missing, and a wait that never ends still fails.
 */
export const ASYNC_UTIL_TIMEOUT_MS = 10_000;

/**
 * The integration project. A test file belongs here when it meets one of these
 * criteria, directly or through a local module it imports;
 * features/test-limits.test.ts fails a file that meets any of them and is
 * missing:
 *
 * 1. It imports the fake host, the app renderer or a plugin entry.
 * 2. It reads computed style through features/contract/surface.ts. jsdom's
 *    first getComputedStyle in a file costs about 0.6 s, and such files
 *    passed the unit limit alone but took over 5 s on a host at load 50.
 * 3. It starts a child process: it imports node:child_process (or execa or
 *    cross-spawn). The supply-chain checks run npm; the stage test runs
 *    mkfifo.
 *
 * The limit is set for the whole file, never per test.
 */
export const INTEGRATION_FILES: readonly string[] = [
  "shell.test.ts",
  "features/migrations.test.ts",
  "features/settings.test.tsx",
  "features/test-limits.test.ts",
  "features/appearance/root.test.ts",
  "features/appearance/server.test.ts",
  "features/background/app.test.tsx",
  "features/background/backdrop.test.ts",
  "features/background/docs.test.ts",
  "features/background/editor.test.tsx",
  "features/background/editor-revision.test.tsx",
  "features/background/server.test.ts",
  "features/background/stage.test.ts",
  "features/chat/app.test.tsx",
  "features/chat/editor.test.tsx",
  "features/chat/server.test.ts",
  "features/genui/server.test.ts",
  "features/genui/agent/tools.test.ts",
  "features/genui/availability.test.tsx",
  "features/genui/clear-memory.test.tsx",
  "features/genui/server-agent.test.ts",
  "features/genui/agent/cli.test.ts",
  "features/genui/packs-provider-fixture.test.ts",
  "features/genui/components-section-late-file.test.tsx",
  "features/genui/components-section-late-list.test.tsx",
  "features/genui/components-section-late-check.test.tsx",
  "features/genui/components-section-late-add.test.tsx",
  "features/genui/server-import.test.ts",
  "features/genui/server-commands.test.ts",
  "features/genui/report-pack.test.ts",
  "features/genui/gallery-world.test.ts",
  "features/genui/fence/report-replay.test.tsx",
  "features/genui/agreement.test.ts",
  "features/shared/synced-read.test.tsx",
  "features/genui/fence/answers.test.tsx",
  "features/genui/fence/fence.test.tsx",
  "features/genui/fence/fence-replay.test.tsx",
  "features/genui/fence/recipe.test.tsx",
  "features/genui/components-section.test.tsx",
  "features/genui/style-section.test.tsx",
  "features/genui/settings.test.tsx",
  "features/genui/fence/fence-reactive.test.tsx",
  "features/genui/fence/fence-listeners.test.tsx",
  "features/contract/surface.test.ts",
  "features/fonts/editor.test.tsx",
  "features/fonts/local-file.test.ts",
  "features/fonts/server.test.ts",
  "features/fonts/stage.test.ts",
  "features/theme-sync/fonts.test.ts",
  "features/theme-sync/server.test.ts",
  "features/theme-sync/signal-panels.test.tsx",
  "features/theme-sync/transitions.test.ts",
  "features/shell/shell.test.tsx",
  "features/theme-view/view.test.tsx",
  "themes/fixtures/consumer.test.ts",
  "themes/fixtures/author.test.ts",
  "themes/shared/install-status.test.ts",
  "themes/shared/theme-app.test.tsx",
  "themes/shared/theme-server.test.ts",
  "themes/theme-default/template.test.ts",
  "scripts/supply-chain.test.ts",
  "scripts/paired-build.gate.test.ts",
  "scripts/scan-scope.test.ts",
  "scripts/release/self-scan.test.ts",
  "scripts/release/history.test.ts",
  "scripts/release/reproducible.test.ts",
  "scripts/release/cli.test.ts",
  "themes/shared/template-pack.test.ts",
  "test/browser/editors.test.tsx",
];

/**
 * How many workers a run uses. A test lane that runs several suites side by
 * side gives each its share in HEAVY_MAX_WORKERS: a worker count, or a
 * percentage of the cores ("50%"). Unset or empty, it is undefined and Vitest
 * keeps its default (all cores but one for a run). Anything else is refused,
 * so a typo cannot silently run at full width. vitest.config.ts sets it at the
 * root, which both projects inherit; --maxWorkers on the command line still
 * overrides it.
 */
export function maxWorkersFrom(env: Readonly<Record<string, string | undefined>>): number | string | undefined {
  const value = env.HEAVY_MAX_WORKERS?.trim();
  if (value === undefined || value === "") return undefined;
  if (/^[1-9]\d*$/.test(value)) return Number(value);
  if (/^([1-9]\d?|100)%$/.test(value)) return value;
  throw new Error(`HEAVY_MAX_WORKERS must be a worker count or a percentage of the cores (1%–100%), not ${JSON.stringify(value)}`);
}

/** Each project's effective limit; the setup file fails any test that runs with another. */
export const PROJECT_LIMITS: Readonly<Record<string, number>> = {
  integration: INTEGRATION_TIMEOUT_MS,
  unit: UNIT_TIMEOUT_MS,
};

/**
 * Why a test must fail before it runs: its effective limit is not its
 * project's. The setup file runs this for every test, so a test cannot set
 * its own limit; null when the limit is right.
 */
export function limitError(test: { name: string; project: string; timeout: number }): string | null {
  const expected = PROJECT_LIMITS[test.project];
  if (test.timeout === expected) return null;
  return (
    `"${test.name}" runs with a ${test.timeout} ms limit, but the ${test.project} project's is ${expected} ms. ` +
    "Move the file between projects in vitest.limits.ts instead of setting a limit on the test."
  );
}

/**
 * Negative fixtures for features/test-limits.test.ts's membership check:
 * files outside the integration project that meet a criterion. Never run.
 */
export const LIMIT_FIXTURES: readonly string[] = [
  "features/test-limits-fixtures/commented.fixture.ts",
  "features/test-limits-fixtures/computed-style.fixture.ts",
  "features/test-limits-fixtures/directory.fixture.ts",
  "features/test-limits-fixtures/js-specifier.fixture.ts",
  "features/test-limits-fixtures/mixed.fixture.ts",
  "features/test-limits-fixtures/spawns.fixture.ts",
];
