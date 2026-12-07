// Where a report is read from, and every way that can fail. Server only.
//
// Two roots, each resolved on the call: the thread's storage, and the
// workspace of its environment when that can be read now. A path names one:
// `$BB_THREAD_STORAGE/…` thread storage, a relative path the workspace, an
// absolute path the root that holds it (the deeper one when both do). The path
// is checked against its root lexically before anything is read, then read on
// the root's own host with an absolute path inside an absolute root. Symlinks
// are the host's to resolve: it realpaths the root and the target, refuses a
// target outside the root, and refuses a root that is itself a symlink. Its
// errors become typed reasons; anything unknown is `read-failed`, never data.
import {
  experimental_getRelativeHostPath as getRelativeHostPath,
  experimental_isHostPathWithin as isHostPathWithin,
  experimental_normalizeHostPath as normalizeHostPath,
  experimental_resolveHostPath as resolveHostPath,
} from "@get-bb/plugin-sdk";

/** The most a report may be, in bytes. */
export const REPORT_MAX_BYTES = 2 * 1024 * 1024;

/** The Source line's path, at most, in code points. */
const SOURCE_PATH_MAX = 120;

export interface EnvironmentFacts {
  path: string | null;
  hostId: string;
  projectId: string;
  status: string;
  phase: string;
  hostLifecycle: string;
}

export interface HostRead {
  content: string;
  contentEncoding: "utf8" | "base64";
  sizeBytes: number;
}

/** What the source needs from BB. */
export interface ReportHost {
  /** The thread's storage root and the host that holds it. */
  storage(threadId: string, signal: AbortSignal): Promise<{ hostId: string; rootPath: string }>;
  /** The thread's environment, or null when it has none. */
  environment(threadId: string, signal: AbortSignal): Promise<EnvironmentFacts | null>;
  /** One file read on `hostId`, `path` absolute inside the absolute `rootPath`. */
  read(args: { hostId: string; rootPath: string; path: string; signal: AbortSignal }): Promise<HostRead>;
}

export type ReadReason =
  | "not-found"
  | "not-a-file"
  | "outside-root"
  | "unknown-environment"
  | "root-unavailable"
  | "host-unavailable"
  | "too-large"
  | "not-text"
  | "read-failed";

export type RootName = "thread storage" | "workspace";

/** What the reader is told the data came from: a root and the path inside it, or the path as given. */
export interface ReportSource {
  root: RootName | null;
  path: string;
}

export type ReportRead =
  | { ok: true; text: string; source: ReportSource; rootPath: string; filePath: string }
  | { ok: false; reason: ReadReason; source: ReportSource; size?: number };

interface Root {
  name: RootName;
  hostId: string;
  rootPath: string;
}

type Resolved = { ok: true; root: Root } | { ok: false; reason: ReadReason };

const HOST_CODES = new Set(["host_unavailable", "host_disconnected", "host_not_found"]);

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

/** A host error's code and message: the response body's where it has one. */
function errorParts(error: unknown): { code: string | null; message: string } {
  const body = fieldOf(error, "body");
  const code = fieldOf(body, "code") ?? fieldOf(error, "code");
  const message = fieldOf(body, "message") ?? fieldOf(error, "message");
  return { code: typeof code === "string" ? code : null, message: typeof message === "string" ? message : "" };
}

/** Why a host call failed, from bb-app 0.51.0's codes and `invalid_path` texts. */
export function readFailure(error: unknown): { reason: ReadReason; size?: number } {
  const { code, message } = errorParts(error);
  switch (code) {
    case "ENOENT":
      return { reason: "not-found" };
    case "file_too_large": {
      const size = /^File size (\d+) bytes/.exec(message);
      return size === null ? { reason: "too-large" } : { reason: "too-large", size: Number(size[1]) };
    }
    case "invalid_path":
      if (/ escapes read root$/.test(message)) return { reason: "outside-root" };
      if (/^Root path ".*" (must not be a symlink|is not a directory)$/s.test(message)) return { reason: "root-unavailable" };
      if (message === "Path is a directory, not a file" || message === "Path is not a regular file") return { reason: "not-a-file" };
      return { reason: "read-failed" };
    default:
      return { reason: code !== null && HOST_CODES.has(code) ? "host-unavailable" : "read-failed" };
  }
}

async function storageRoot(host: ReportHost, threadId: string, signal: AbortSignal): Promise<Resolved> {
  try {
    const { hostId, rootPath } = await host.storage(threadId, signal);
    return { ok: true, root: { name: "thread storage", hostId, rootPath } };
  } catch (error) {
    return { ok: false, reason: readFailure(error).reason === "host-unavailable" ? "host-unavailable" : "root-unavailable" };
  }
}

/** The workspace, when the thread's environment is this project's, ready and active on an active host. */
async function workspaceRoot(host: ReportHost, ctx: { threadId: string; projectId: string }, signal: AbortSignal): Promise<Resolved> {
  let environment: EnvironmentFacts | null;
  try {
    environment = await host.environment(ctx.threadId, signal);
  } catch {
    return { ok: false, reason: "unknown-environment" };
  }
  if (
    environment === null ||
    environment.path === null ||
    environment.projectId !== ctx.projectId ||
    environment.status !== "ready" ||
    environment.phase !== "active" ||
    environment.hostLifecycle !== "active"
  ) {
    return { ok: false, reason: "unknown-environment" };
  }
  return { ok: true, root: { name: "workspace", hostId: environment.hostId, rootPath: environment.path } };
}

const STORAGE_PREFIX = /^\$(?:BB_THREAD_STORAGE|\{BB_THREAD_STORAGE\})(?:[/\\](.*))?$/s;

/** `path` inside `root`, absolute; null when it leaves the root lexically. */
function within(root: Root, path: string): { filePath: string; relative: string } | null {
  // A POSIX root takes `\` as a separator too: a host that reads it as one must not see an escape we did not.
  const given = root.rootPath.startsWith("/") ? path.replace(/\\/g, "/") : path;
  const filePath = resolveHostPath({ rootPath: root.rootPath, path: given === "" ? "." : given });
  if (filePath === null || !isHostPathWithin({ rootPath: root.rootPath, candidatePath: filePath })) return null;
  const relative = getRelativeHostPath({ rootPath: root.rootPath, candidatePath: filePath });
  return relative === null ? null : { filePath, relative: relative.replace(/\\/g, "/") };
}

/** The Source line: the root's name and the path inside it, or the path as given, on one line. */
export function sourceText(source: ReportSource): string {
  if (source.root !== null) return `${source.root} ${source.path}`;
  const line = source.path.replace(/\s+/gu, " ").trim();
  const chars = Array.from(line);
  return chars.length <= SOURCE_PATH_MAX ? line : `${chars.slice(0, SOURCE_PATH_MAX - 1).join("")}…`;
}

/** Reads the report `requested` names, for the thread in `ctx`. */
export async function readReport(host: ReportHost, ctx: { threadId: string; projectId: string; signal: AbortSignal }, requested: string): Promise<ReportRead> {
  const asGiven: ReportSource = { root: null, path: requested };
  const refuse = (reason: ReadReason, source = asGiven, size?: number): ReportRead => (size === undefined ? { ok: false, reason, source } : { ok: false, reason, source, size });

  let root: Root;
  let place: { filePath: string; relative: string } | null;
  const prefixed = STORAGE_PREFIX.exec(requested);
  if (prefixed !== null || normalizeHostPath(requested) === null) {
    const resolved = prefixed !== null ? await storageRoot(host, ctx.threadId, ctx.signal) : await workspaceRoot(host, ctx, ctx.signal);
    if (!resolved.ok) return refuse(resolved.reason);
    root = resolved.root;
    place = within(root, prefixed !== null ? (prefixed[1] ?? "") : requested);
  } else {
    // Absolute: the root that holds it, the deeper one when both do.
    const roots = await Promise.all([storageRoot(host, ctx.threadId, ctx.signal), workspaceRoot(host, ctx, ctx.signal)]);
    const holding = roots
      .flatMap((r) => (r.ok ? [{ root: r.root, place: within(r.root, requested) }] : []))
      .filter((r) => r.place !== null)
      .sort((a, b) => b.root.rootPath.length - a.root.rootPath.length)[0];
    if (holding === undefined) {
      // A root that could not be resolved may be the one that holds it: say why, the workspace's reason first.
      const unresolved = [roots[1], roots[0]].find((r) => !r.ok);
      return refuse(unresolved === undefined || unresolved.ok ? "outside-root" : unresolved.reason);
    }
    root = holding.root;
    place = holding.place;
  }
  if (place === null) return refuse("outside-root");
  const source: ReportSource = { root: root.name, path: place.relative };
  if (place.relative === "") return refuse("not-a-file", source);

  let read: HostRead;
  try {
    read = await host.read({ hostId: root.hostId, rootPath: root.rootPath, path: place.filePath, signal: ctx.signal });
  } catch (error) {
    const failure = readFailure(error);
    return refuse(failure.reason, source, failure.size);
  }
  if (read.sizeBytes > REPORT_MAX_BYTES) return refuse("too-large", source, read.sizeBytes);
  if (read.contentEncoding !== "utf8") return refuse("not-text", source);
  const bytes = Buffer.byteLength(read.content, "utf8");
  if (bytes > REPORT_MAX_BYTES) return refuse("too-large", source, bytes);
  if (bytes !== read.sizeBytes) return refuse("read-failed", source);
  return { ok: true, text: read.content, source, rootPath: root.rootPath, filePath: place.filePath };
}
