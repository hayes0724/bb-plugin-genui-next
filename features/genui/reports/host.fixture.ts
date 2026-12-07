// Test-only: a ReportHost over the real file system, for the report source's
// rows. Its `read` follows what bb-app 0.51.0's host daemon does for
// `host.read_file` with a `rootPath`, with the same error codes and texts:
//
// - `rootPath` and `path` must both be absolute (`invalid_path`, "rootPath
//   must be absolute" / "Path must be absolute");
// - `path` must stay inside `rootPath` lexically (`invalid_path`,
//   `Path "<path>" escapes read root`);
// - the root is lstat'd: a symlink is refused (`Root path "<root>" must not
//   be a symlink`), and so is a non-directory (`Root path "<root>" is not a
//   directory`); a missing one is `ENOENT`;
// - the root and the target are realpath'd, and a target outside the root is
//   refused as escaping (`ENOENT`, "Path does not exist: <path>", when missing);
// - the target must be a regular file (`Path is a directory, not a file`,
//   `Path is not a regular file`);
// - a file over the size limit is `file_too_large` (25 MiB on the daemon;
//   smaller here when a row asks);
// - content is utf8 when it decodes as UTF-8, base64 otherwise.
//
// Errors are shaped like the SDK's BbHttpError: `code`, `status`, and a body
// with the code and message.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { EnvironmentFacts, HostRead, ReportHost } from "./source";

export class FakeHostError extends Error {
  readonly body: { code: string; message: string };
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.body = { code, message };
  }
}

const invalid = (message: string) => new FakeHostError("invalid_path", message);
const missing = (path: string) => new FakeHostError("ENOENT", `Path does not exist: ${path}`, 404);

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

function enoent<T>(path: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") throw missing(path);
    throw error;
  }
}

/** The daemon's read, over this machine's file system. */
export function daemonRead({ rootPath, path }: { rootPath: string; path: string }, limit = 25 * 1024 * 1024): HostRead {
  if (!isAbsolute(rootPath)) throw invalid("rootPath must be absolute");
  if (!isAbsolute(path)) throw invalid("Path must be absolute");
  if (!inside(rootPath, path)) throw invalid(`Path "${path}" escapes read root`);
  const rootStat = enoent(path, () => lstatSync(rootPath));
  if (rootStat.isSymbolicLink()) throw invalid(`Root path "${rootPath}" must not be a symlink`);
  if (!rootStat.isDirectory()) throw invalid(`Root path "${rootPath}" is not a directory`);
  const realRoot = realpathSync(rootPath);
  const target = enoent(path, () => realpathSync(path));
  if (!inside(realRoot, target)) throw invalid(`Path "${path}" escapes read root`);
  const stat = statSync(target);
  if (stat.isDirectory()) throw invalid("Path is a directory, not a file");
  if (!stat.isFile()) throw invalid("Path is not a regular file");
  if (stat.size > limit) throw new FakeHostError("file_too_large", `File size ${stat.size} bytes exceeds the ${Math.floor(limit / (1024 * 1024))} MB limit`, 413);
  const bytes = readFileSync(target);
  let content: string;
  let contentEncoding: "utf8" | "base64";
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    contentEncoding = "utf8";
  } catch {
    content = bytes.toString("base64");
    contentEncoding = "base64";
  }
  return { content, contentEncoding, sizeBytes: stat.size };
}

export interface FakeReportHostOptions {
  storage: { hostId: string; rootPath: string } | Error;
  environment?: EnvironmentFacts | null | Error;
  /** The daemon's size limit. */
  limit?: number;
  /** Replaces the daemon read. */
  read?: (args: { hostId: string; rootPath: string; path: string }) => HostRead;
}

export function fakeReportHost(options: FakeReportHostOptions) {
  const reads: Array<{ hostId: string; rootPath: string; path: string }> = [];
  const host: ReportHost = {
    storage: async () => {
      if (options.storage instanceof Error) throw options.storage;
      return options.storage;
    },
    environment: async () => {
      if (options.environment instanceof Error) throw options.environment;
      return options.environment ?? null;
    },
    read: async ({ hostId, rootPath, path }) => {
      reads.push({ hostId, rootPath, path });
      return options.read?.({ hostId, rootPath, path }) ?? daemonRead({ rootPath, path }, options.limit);
    },
  };
  return { host, reads };
}

/** An environment that can be read: ready, active, on an active host. */
export const readyEnvironment = (path: string, overrides: Partial<EnvironmentFacts> = {}): EnvironmentFacts => ({
  path,
  hostId: "host-w",
  projectId: "p",
  status: "ready",
  phase: "active",
  hostLifecycle: "active",
  ...overrides,
});

/** A ReportHost for tools that never read a report here. */
export const NO_REPORTS: ReportHost = {
  storage: async () => {
    throw new Error("no reports here");
  },
  environment: async () => null,
  read: async () => {
    throw new Error("no reports here");
  },
};
