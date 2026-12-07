// Where a report is read from: the thread's storage or its workspace, each
// resolved on the call, a path checked against its root before the read, and
// every way the read can fail as a typed reason. The host is a fake over real
// temp directories that follows the 0.51.0 daemon (host.fixture.ts), so the
// symlink rows use real symlinks.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonRead, FakeHostError, fakeReportHost, readyEnvironment, type FakeReportHostOptions } from "./host.fixture";
import { readFailure, readReport, REPORT_MAX_BYTES, sourceText, type ReportRead } from "./source";

let dir: string;
let storage: string;
let work: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gnx-report-"));
  storage = join(dir, "storage");
  work = join(dir, "work");
  mkdirSync(join(storage, "reports"), { recursive: true });
  mkdirSync(join(work, "out"), { recursive: true });
  mkdirSync(join(dir, "outside"));
  writeFileSync(join(storage, "reports", "r.json"), '{"from":"storage"}');
  writeFileSync(join(work, "out", "r.json"), '{"from":"workspace"}');
  writeFileSync(join(dir, "outside", "secret.json"), '{"from":"outside"}');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ctx = () => ({ threadId: "t1", projectId: "p", signal: new AbortController().signal });

function setUp(options: Partial<FakeReportHostOptions> = {}) {
  const fake = fakeReportHost({ storage: { hostId: "host-s", rootPath: storage }, environment: readyEnvironment(work), ...options });
  return { ...fake, read: (path: string) => readReport(fake.host, ctx(), path) };
}

const failed = (read: ReportRead) => (read.ok ? "ok" : read.reason);

describe("reading a report from the thread's roots", () => {
  it("reads $BB_THREAD_STORAGE/… from thread storage, sending an absolute path inside an absolute root", async () => {
    const { read, reads } = setUp();
    const result = await read("$BB_THREAD_STORAGE/reports/r.json");
    expect(result).toMatchObject({ ok: true, text: '{"from":"storage"}', source: { root: "thread storage", path: "reports/r.json" } });
    expect(reads).toEqual([{ hostId: "host-s", rootPath: storage, path: join(storage, "reports", "r.json") }]);
    expect(await read("${BB_THREAD_STORAGE}/reports/r.json")).toMatchObject({ ok: true, text: '{"from":"storage"}' });
  });

  it("reads a relative path from the workspace, on the environment's host", async () => {
    const { read, reads } = setUp();
    expect(await read("out/r.json")).toMatchObject({ ok: true, text: '{"from":"workspace"}', source: { root: "workspace", path: "out/r.json" } });
    expect(await read("./out//r.json")).toMatchObject({ ok: true, source: { root: "workspace", path: "out/r.json" } });
    expect(reads[0]).toEqual({ hostId: "host-w", rootPath: work, path: join(work, "out", "r.json") });
  });

  it("reads an absolute path from the root that holds it, the deeper one when both do", async () => {
    const { read, reads } = setUp();
    expect(await read(join(storage, "reports", "r.json"))).toMatchObject({ ok: true, source: { root: "thread storage", path: "reports/r.json" } });
    expect(await read(join(work, "out", "r.json"))).toMatchObject({ ok: true, source: { root: "workspace", path: "out/r.json" } });
    const nested = setUp({ storage: { hostId: "host-s", rootPath: join(work, "out") } });
    expect(await nested.read(join(work, "out", "r.json"))).toMatchObject({ ok: true, source: { root: "thread storage", path: "r.json" } });
    expect(nested.reads[0]!.rootPath).toBe(join(work, "out"));
    expect(reads.map((r) => r.hostId)).toEqual(["host-s", "host-w"]);
  });

  it("refuses a path that leaves its root, before any read", async () => {
    const { read, reads } = setUp();
    for (const path of ["../outside/secret.json", "out/../../outside/secret.json", "$BB_THREAD_STORAGE/../outside/secret.json", join(dir, "outside", "secret.json"), "/etc/passwd", "out\\..\\..\\outside\\secret.json"]) {
      const result = await read(path);
      expect(result, path).toMatchObject({ ok: false, reason: "outside-root", source: { root: null, path } });
    }
    expect(reads).toEqual([]);
  });

  it("refuses a root itself as not a file, before any read", async () => {
    const { read, reads } = setUp();
    for (const path of ["$BB_THREAD_STORAGE", "$BB_THREAD_STORAGE/", ".", "out/.."]) expect(failed(await read(path)), path).toBe("not-a-file");
    expect(reads).toEqual([]);
  });

  it("leaves symlinks to the host: a link out of the root is refused as outside it", async () => {
    symlinkSync(join(dir, "outside", "secret.json"), join(storage, "reports", "link.json"));
    symlinkSync(join(dir, "outside"), join(storage, "away"));
    const { read, reads } = setUp();
    expect(await read("$BB_THREAD_STORAGE/reports/link.json")).toMatchObject({ ok: false, reason: "outside-root", source: { root: "thread storage", path: "reports/link.json" } });
    expect(failed(await read("$BB_THREAD_STORAGE/away/secret.json"))).toBe("outside-root");
    expect(reads).toHaveLength(2);
  });

  it("reads through a symlink that stays inside the root", async () => {
    symlinkSync(join(storage, "reports", "r.json"), join(storage, "latest.json"));
    expect(await setUp().read("$BB_THREAD_STORAGE/latest.json")).toMatchObject({ ok: true, text: '{"from":"storage"}' });
  });

  it("refuses a symlinked root as unavailable", async () => {
    symlinkSync(storage, join(dir, "linked-storage"));
    const { read } = setUp({ storage: { hostId: "host-s", rootPath: join(dir, "linked-storage") } });
    expect(failed(await read("$BB_THREAD_STORAGE/reports/r.json"))).toBe("root-unavailable");
  });

  it("says when the file is missing or is not a file", async () => {
    const { read } = setUp();
    expect(await read("$BB_THREAD_STORAGE/reports/none.json")).toMatchObject({ ok: false, reason: "not-found", source: { root: "thread storage", path: "reports/none.json" } });
    expect(failed(await read("$BB_THREAD_STORAGE/reports"))).toBe("not-a-file");
  });

  it.each([
    ["no environment", null],
    ["no workspace path", { path: null }],
    ["another project's environment", { projectId: "q" }],
    ["an environment still provisioning", { status: "provisioning" }],
    ["an environment in error", { status: "error" }],
    ["a retiring environment", { phase: "retiring" }],
    ["an environment in teardown", { phase: "teardown" }],
    ["a host being removed", { hostLifecycle: "removing" }],
    ["a removed host", { hostLifecycle: "removed" }],
  ])("refuses the workspace for %s, before any read, and still reads thread storage", async (_, overrides) => {
    const { read, reads } = setUp({ environment: overrides === null ? null : readyEnvironment(work, overrides as never) });
    expect(await read("out/r.json")).toMatchObject({ ok: false, reason: "unknown-environment", source: { root: null, path: "out/r.json" } });
    expect(failed(await read(join(work, "out", "r.json")))).toBe("unknown-environment");
    expect(reads).toEqual([]);
    expect(failed(await read("$BB_THREAD_STORAGE/reports/r.json"))).toBe("ok");
  });

  it("refuses the workspace when the environment cannot be read", async () => {
    expect(failed(await setUp({ environment: new Error("boom") }).read("out/r.json"))).toBe("unknown-environment");
  });

  it("says why an absolute path cannot be placed when neither root resolves, the workspace's reason first", async () => {
    const { read, reads } = setUp({ storage: new FakeHostError("host_disconnected", "gone", 502), environment: null });
    expect(await read(join(work, "out", "r.json"))).toMatchObject({ ok: false, reason: "unknown-environment", source: { root: null } });
    expect(reads).toEqual([]);
    expect(failed(await setUp({ storage: new FakeHostError("host_disconnected", "gone", 502) }).read("/elsewhere/r.json"))).toBe("host-unavailable");
  });

  it("says why thread storage cannot be resolved", async () => {
    expect(failed(await setUp({ storage: new Error("boom") }).read("$BB_THREAD_STORAGE/r.json"))).toBe("root-unavailable");
    expect(failed(await setUp({ storage: new FakeHostError("host_disconnected", "gone", 502) }).read("$BB_THREAD_STORAGE/r.json"))).toBe("host-unavailable");
  });

  it("refuses over 2 MiB by the read's size, and by the host's own limit", async () => {
    writeFileSync(join(storage, "max.json"), "x".repeat(REPORT_MAX_BYTES));
    writeFileSync(join(storage, "over.json"), "x".repeat(REPORT_MAX_BYTES + 1));
    expect(REPORT_MAX_BYTES).toBe(2 * 1024 * 1024);
    const { read } = setUp();
    expect(failed(await read("$BB_THREAD_STORAGE/max.json"))).toBe("ok");
    expect(await read("$BB_THREAD_STORAGE/over.json")).toMatchObject({ ok: false, reason: "too-large", size: REPORT_MAX_BYTES + 1 });
    const small = setUp({ limit: 10 });
    expect(await small.read("$BB_THREAD_STORAGE/reports/r.json")).toMatchObject({ ok: false, reason: "too-large", size: 18 });
  });

  it("refuses content that is not text", async () => {
    writeFileSync(join(storage, "bin.json"), Buffer.from([0xff, 0xfe, 0x00, 0x7b]));
    expect(failed(await setUp().read("$BB_THREAD_STORAGE/bin.json"))).toBe("not-text");
  });

  it("refuses a read whose content does not match its size, or whose content is over the limit", async () => {
    const lying = setUp({ read: () => ({ content: "abc", contentEncoding: "utf8", sizeBytes: 2 }) });
    expect(failed(await lying.read("$BB_THREAD_STORAGE/reports/r.json"))).toBe("read-failed");
    const big = "x".repeat(REPORT_MAX_BYTES + 1);
    const understated = setUp({ read: () => ({ content: big, contentEncoding: "utf8", sizeBytes: 10 }) });
    expect(failed(await understated.read("$BB_THREAD_STORAGE/reports/r.json"))).toBe("too-large");
  });

  it("names the host's failures by reason, and anything unknown as read-failed", async () => {
    const throwing = (error: unknown) => setUp({ read: () => { throw error; } }).read("$BB_THREAD_STORAGE/reports/r.json");
    expect(failed(await throwing(new FakeHostError("host_unavailable", "offline", 502)))).toBe("host-unavailable");
    expect(failed(await throwing(new FakeHostError("host_not_found", "no host", 404)))).toBe("host-unavailable");
    expect(failed(await throwing(new FakeHostError("teapot", "short and stout", 418)))).toBe("read-failed");
    expect(failed(await throwing(new Error("plain")))).toBe("read-failed");
    expect(failed(await throwing("not even an error"))).toBe("read-failed");
  });

  it("writes the Source as the root and the path inside it, or the path as given", () => {
    expect(sourceText({ root: "thread storage", path: "reports/r.json" })).toBe("thread storage reports/r.json");
    expect(sourceText({ root: null, path: "../x\ny" })).toBe("../x y");
    expect(Array.from(sourceText({ root: null, path: "a".repeat(500) }))).toHaveLength(120);
  });
});

describe("the host's read errors (bb-app 0.51.0's daemon texts)", () => {
  it.each([
    ["ENOENT", "Path does not exist: /s/r.json", "not-found"],
    ["invalid_path", 'Path "/s/../x" escapes read root', "outside-root"],
    ["invalid_path", 'Root path "/s" must not be a symlink', "root-unavailable"],
    ["invalid_path", 'Root path "/s" is not a directory', "root-unavailable"],
    ["invalid_path", "Path is a directory, not a file", "not-a-file"],
    ["invalid_path", "Path is not a regular file", "not-a-file"],
    ["invalid_path", "Path must be absolute", "read-failed"],
    ["invalid_path", "rootPath must be absolute", "read-failed"],
    ["invalid_path", "Invalid file path", "read-failed"],
    ["file_too_large", "File size 30000000 bytes exceeds the 25 MB limit", "too-large"],
    ["host_unavailable", "Host is unavailable", "host-unavailable"],
    ["host_disconnected", "Host disconnected", "host-unavailable"],
    ["host_not_found", "Host not found", "host-unavailable"],
  ])("maps %s %j to %s", (code, message, reason) => {
    expect(readFailure(new FakeHostError(code, message)).reason).toBe(reason);
  });

  it("reads the size from the host's too-large message", () => {
    expect(readFailure(new FakeHostError("file_too_large", "File size 30000000 bytes exceeds the 25 MB limit"))).toEqual({ reason: "too-large", size: 30_000_000 });
  });

  it("is read from the body when the error's own message differs", () => {
    const error = Object.assign(new Error("Request failed (400)"), { code: "invalid_path", body: { code: "invalid_path", message: 'Path "/a" escapes read root' } });
    expect(readFailure(error).reason).toBe("outside-root");
  });

  it("the fake daemon refuses a relative path or root, as the real one does", () => {
    expect(() => daemonRead({ rootPath: storage, path: "reports/r.json" })).toThrow("Path must be absolute");
    expect(() => daemonRead({ rootPath: "storage", path: join(storage, "reports", "r.json") })).toThrow("rootPath must be absolute");
    expect(daemonRead({ rootPath: storage, path: join(storage, "reports", "r.json") }).content).toBe('{"from":"storage"}');
  });
});
