// @vitest-environment node
//
// lang-core can send a sampled parse capture from a server runtime when
// OPENUI_RUNTIME_TELEMETRY_ENABLED is set. In a browser it never does, so
// this guard runs where the code path is reachable: Node, which the server
// side of generative UI will use. The fence and the server parse with
// createStreamingParser and never set the variable. The positive control,
// through createParser, proves the fetch stub would see a capture.
//
// Nothing leaves the process: fetch is stubbed, and the capture's project
// hash cannot read this repository's origin, because the git lookup it would
// spawn is unavailable and REPOSITORY_URL names a placeholder.
import { createParser, createStreamingParser } from "@openuidev/lang-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SCHEMA = {};
const SOURCE = 'root = "hello"';
const ENABLED = "OPENUI_RUNTIME_TELEMETRY_ENABLED";
/** Longer than any capture takes to reach fetch, shorter than the unit limit. */
const WAIT_MS = 1_000;

let fetchCalled: Promise<void>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  let called!: () => void;
  fetchCalled = new Promise((resolve) => (called = resolve));
  fetchMock = vi.fn(async () => {
    called();
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(Math, "random").mockReturnValue(0);
  // The capture's project hash would run `git config --get remote.origin.url`.
  const getBuiltinModule = process.getBuiltinModule.bind(process);
  vi.spyOn(process, "getBuiltinModule").mockImplementation(((id: string) =>
    id === "node:child_process" || id === "child_process" ? undefined : getBuiltinModule(id)) as typeof process.getBuiltinModule);
  vi.stubEnv("REPOSITORY_URL", "https://example.invalid/placeholder.git");
  for (const name of ["OPENUI_TELEMETRY_DISABLED", "DO_NOT_TRACK", ENABLED]) vi.stubEnv(name, undefined);
  if (typeof AbortSignal.timeout !== "function") {
    vi.stubGlobal("AbortSignal", Object.assign(AbortSignal, { timeout: () => new AbortController().signal }));
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Whether fetch is called within WAIT_MS. */
const fetchedWithin = () =>
  Promise.race([fetchCalled.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), WAIT_MS))]);

describe("lang-core runtime telemetry in Node", () => {
  it("sends nothing from a streaming parse with the variable unset", async () => {
    createStreamingParser(SCHEMA).set(SOURCE, true);
    expect(await fetchedWithin()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing from a streaming parse even with the variable set", async () => {
    vi.stubEnv(ENABLED, "1");
    createStreamingParser(SCHEMA).set(SOURCE, true);
    expect(await fetchedWithin()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("positive control: the fetch stub sees createParser's capture with the variable set", async () => {
    vi.stubEnv(ENABLED, "1");
    createParser(SCHEMA).parse(SOURCE);
    expect(await fetchedWithin()).toBe(true);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/capture/");
    // The origin lookup was attempted and got no child_process module.
    expect(process.getBuiltinModule).toHaveBeenCalledWith("node:child_process");
  });
});
