import { configDefaults, defineConfig } from "vitest/config";
import { INTEGRATION_FILES, INTEGRATION_TIMEOUT_MS } from "./vitest.limits";

// Two projects, one `vitest run`: integration (INTEGRATION_FILES, 30 s for
// tests and hooks) and unit (every other test file, Vitest's defaults).
const setupFiles = ["vitest.setup.ts"];

export default defineConfig({
  test: {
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
