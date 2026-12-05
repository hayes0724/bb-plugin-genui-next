import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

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

/** A test that loads a plugin entry or drives a fake host is integration-style. */
const INTEGRATION = /createFakePluginHost|loadPluginApp|renderSlot|seedBaselineHost|upgradeHost/;
const RAISED = /useIntegrationTimeouts\(\)|INTEGRATION_TIMEOUT_MS|setConfig|testTimeout|hookTimeout/;

describe("test time limits", () => {
  const files = testFiles().filter((file) => file !== "features/test-timeouts.test.ts");

  it("finds the test files", () => {
    expect(files).toContain("shell.test.ts");
    expect(files).toContain("features/migrations.test.ts");
  });

  it("gives every integration-style test file the integration limits", () => {
    for (const file of files.filter((path) => INTEGRATION.test(readFileSync(join(ROOT, path), "utf8")))) {
      const source = readFileSync(join(ROOT, file), "utf8");
      expect(
        /^useIntegrationTimeouts\(\);$/m.test(source) || /\}, INTEGRATION_TIMEOUT_MS\);/.test(source),
        `${file} loads a plugin entry or a fake host; call useIntegrationTimeouts() at its top, or pass INTEGRATION_TIMEOUT_MS to those tests`,
      ).toBe(true);
    }
  });

  it("keeps unit test files at vitest's default", () => {
    for (const file of files.filter((path) => !INTEGRATION.test(readFileSync(join(ROOT, path), "utf8")))) {
      expect(RAISED.test(readFileSync(join(ROOT, file), "utf8")), `${file} raises a time limit but drives no host`).toBe(false);
    }
  });
});
