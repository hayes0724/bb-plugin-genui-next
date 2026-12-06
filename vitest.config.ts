import { configDefaults, defineConfig } from "vitest/config";
import { FIXTURES_ENV, INTEGRATION_FILES, INTEGRATION_TIMEOUT_MS, LIMIT_FIXTURES } from "./vitest.limits";

// Two projects, one `vitest run`: integration (INTEGRATION_FILES, 30 s for
// tests and hooks) and unit (every other test file, Vitest's defaults).
const fixtures = process.env[FIXTURES_ENV] === "1";
const setupFiles = ["vitest.setup.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "integration",
          include: fixtures ? [] : [...INTEGRATION_FILES],
          testTimeout: INTEGRATION_TIMEOUT_MS,
          hookTimeout: INTEGRATION_TIMEOUT_MS,
          setupFiles,
        },
      },
      {
        test: {
          name: "unit",
          include: fixtures ? [...LIMIT_FIXTURES] : ["**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, "dist/**", ...INTEGRATION_FILES],
          setupFiles,
        },
      },
    ],
  },
});
