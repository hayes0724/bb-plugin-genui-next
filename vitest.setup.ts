// Runs before every test in both projects (vitest.config.ts): records the
// test's effective time limit and fails it unless that is its project's, and
// in the integration project gives Testing Library's findBy and waitFor
// ASYNC_UTIL_TIMEOUT_MS.
import { beforeEach } from "vitest";
import { assertContentInvariant } from "./features/background/content-invariant.fixture";
import { setContentCheck } from "./features/background/content-store";
import { ASYNC_UTIL_TIMEOUT_MS, PROJECT_LIMITS } from "./vitest.limits";

// The background's content store checks its invariants after every change to
// who holds media bytes, in every test (features/background/content-store.ts).
setContentCheck(assertContentInvariant);

declare module "vitest" {
  interface TaskMeta {
    /** The test's effective limit, in ms; read by features/test-limits.test.ts. */
    timeLimit?: number;
  }
}

beforeEach(async ({ task }) => {
  const project = task.file.projectName ?? "";
  if (project === "integration") {
    // Loaded only here, so unit files do not pay for it.
    const { configure } = await import("@testing-library/dom");
    configure({ asyncUtilTimeout: ASYNC_UTIL_TIMEOUT_MS });
  }
  task.meta.timeLimit = task.timeout;
  const expected = PROJECT_LIMITS[project];
  if (task.timeout !== expected) {
    throw new Error(
      `"${task.name}" runs with a ${task.timeout} ms limit, but the ${project} project's is ${expected} ms. ` +
        "Move the file between projects in vitest.limits.ts instead of setting a limit on the test.",
    );
  }
});
