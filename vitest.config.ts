import { configDefaults, defineConfig } from "vitest/config";
import { INTEGRATION_FILES, INTEGRATION_TIMEOUT_MS, maxWorkersFrom } from "./vitest.limits";

// Two projects, one `vitest run`: integration (INTEGRATION_FILES, 30 s for
// tests and hooks) and unit (every other test file, Vitest's defaults). The
// worker count is the run's (maxWorkersFrom), set at the root so both projects
// share it.
const setupFiles = ["vitest.setup.ts"];
const maxWorkers = maxWorkersFrom(process.env);

export default defineConfig({
  test: {
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    projects: [
      {
        test: {
          name: "integration",
          include: [...INTEGRATION_FILES],
          testTimeout: INTEGRATION_TIMEOUT_MS,
          hookTimeout: INTEGRATION_TIMEOUT_MS,
          setupFiles,
        },
      },
      {
        test: {
          name: "unit",
          include: ["**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, "dist/**", ...INTEGRATION_FILES],
          setupFiles,
        },
      },
    ],
  },
});
