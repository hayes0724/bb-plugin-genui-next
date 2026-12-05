// Test-only time limits. Not imported by the plugin bundles.
import { vi } from "vitest";

/**
 * The limit for an integration-style test: one that loads a plugin entry,
 * drives a fake host or renders the app. These take 1–7 s on a busy shared
 * host, against vitest's 5 s default, which unit tests keep. 30 s is four
 * times the slowest seen under heavy load, and a test that hangs still fails.
 */
export const INTEGRATION_TIMEOUT_MS = 30_000;

/**
 * Raises the test and hook limits to INTEGRATION_TIMEOUT_MS for the rest of
 * the calling test file; vitest resets them before the next file. Call it at
 * the top of the file, before its tests are declared.
 */
export function useIntegrationTimeouts(): void {
  vi.setConfig({ testTimeout: INTEGRATION_TIMEOUT_MS, hookTimeout: INTEGRATION_TIMEOUT_MS });
}
