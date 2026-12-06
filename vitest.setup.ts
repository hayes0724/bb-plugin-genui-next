// Runs before every test in both projects (vitest.config.ts): records the
// test's effective time limit and fails it unless that is its project's, and
// in the integration project gives Testing Library's findBy and waitFor
// ASYNC_UTIL_TIMEOUT_MS.
import { beforeEach } from "vitest";
import { assertContentInvariant } from "./features/background/content-invariant.fixture";
import { setContentCheck } from "./features/background/content-store";
import { assertFontInvariant } from "./features/fonts/fonts-invariant.fixture";
import { setFontCheck } from "./features/fonts/store";
import { ASYNC_UTIL_TIMEOUT_MS, limitError } from "./vitest.limits";

// The background's content store checks its invariants after every change to
// who holds media bytes, in every test (features/background/content-store.ts).
setContentCheck(assertContentInvariant);
// The font store does the same for who holds font files (features/fonts/store.ts).
setFontCheck(assertFontInvariant);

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
  const error = limitError({ name: task.name, project, timeout: task.timeout });
  if (error !== null) throw new Error(error);
});
