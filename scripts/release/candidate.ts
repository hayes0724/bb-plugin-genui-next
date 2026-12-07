// A release candidate as files: a package directory, or an npm pack tarball.
//
// Only regular files and directories are read. A symlink, a hard link, a
// device, a FIFO, or an entry whose path leaves the candidate is an
// "unsafe-entry" finding and is not read. In a tarball the reader takes ustar
// names with their prefix, pax "x" and "g" records, and GNU "L" long names, and
// a name is taken whole or the entry is refused, so a long path is never cut
// into a shorter, different one. npm's "package/" root is stripped. A
// top-level node_modules/ is skipped and counted: it is installed, never
// packed.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { gunzipSync } from "node:zlib";
import { Unreadable } from "./policy.ts";

export interface Finding {
  readonly code: string;
  readonly file: string | null;
  readonly line?: number;
  readonly detail: string;
}

export interface Candidate {
  /** Package-relative POSIX path → bytes. */
  readonly files: ReadonlyMap<string, Buffer>;
  readonly unsafe: readonly Finding[];
  /** Files skipped under a top-level node_modules/. */
  readonly skipped: number;
}

/** A package-relative path, or null when it is absolute, empty or leaves the package. */
export function safePath(path: string): string | null {
  if (path === "" || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return null;
  const normal = posix.normalize(path).replace(/\/$/, "");
  if (normal === "." || normal === ".." || normal.startsWith("../")) return null;
  return normal;
}

const unsafe = (file: string, detail: string): Finding => ({ code: "unsafe-entry", file, detail });

export function readCandidate(path: string): Candidate {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    throw new Unreadable(`the candidate ${path} cannot be read: ${(error as Error).message}`);
  }
  if (stat.isDirectory()) return readDirectory(path);
  if (stat.isFile()) return readTarball(readFileSync(path));
  throw new Unreadable(`the candidate ${path} is neither a directory nor a tarball`);
}

export function readDirectory(root: string): Candidate {
  const files = new Map<string, Buffer>();
  const found: Finding[] = [];
  let skipped = 0;
  const walk = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const relPath = rel === "" ? name : `${rel}/${name}`;
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (rel === "" && name === "node_modules" && stat.isDirectory()) {
        skipped += countFiles(full);
        continue;
      }
      if (stat.isDirectory()) walk(full, relPath);
      else if (stat.isFile()) files.set(relPath, readFileSync(full));
      else found.push(unsafe(relPath, stat.isSymbolicLink() ? "a symbolic link" : "not a regular file or directory"));
    }
  };
  walk(root, "");
  return { files, unsafe: found, skipped };
}

function countFiles(dir: string): number {
  let n = 0;
  for (const name of readdirSync(dir)) {
    const stat = lstatSync(join(dir, name));
    n += stat.isDirectory() ? countFiles(join(dir, name)) : 1;
  }
  return n;
}

const BLOCK = 512;

const field = (block: Buffer, start: number, length: number) => {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};

function sizeOf(block: Buffer): number {
  const raw = block.subarray(124, 136);
  if ((raw[0]! & 0x80) !== 0) {
    // base-256: a big-endian number in the remaining bits.
    let n = raw[0]! & 0x7f;
    for (let i = 1; i < raw.length; i++) n = n * 256 + raw[i]!;
    return n;
  }
  const text = raw.toString("latin1").replace(/\0.*$/s, "").trim();
  if (!/^[0-7]*$/.test(text)) throw new Unreadable(`a tar header has a size that is not octal: ${JSON.stringify(text)}`);
  return text === "" ? 0 : parseInt(text, 8);
}

/** pax records: "<length> <key>=<value>\n", each length counting the whole record. */
export function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    if (space === -1) throw new Unreadable("a pax record has no length");
    const length = Number(data.subarray(at, space).toString("latin1"));
    if (!Number.isInteger(length) || length <= space - at || at + length > data.length) throw new Unreadable("a pax record's length is wrong");
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq === -1 || data[at + length - 1] !== 0x0a) throw new Unreadable("a pax record is malformed");
    records.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return records;
}

export function readTarball(bytes: Buffer): Candidate {
  let tar: Buffer;
  try {
    tar = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
  } catch (error) {
    throw new Unreadable(`the tarball cannot be decompressed: ${(error as Error).message}`);
  }
  const files = new Map<string, Buffer>();
  const found: Finding[] = [];
  let skipped = 0;
  const global = new Map<string, string>();
  let local = new Map<string, string>();
  let longName: string | null = null;
  let longLink: string | null = null;
  let at = 0;
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((b) => b === 0)) break;
    const size = sizeOf(header);
    const type = String.fromCharCode(header[156]!);
    const dataAt = at + BLOCK;
    if (dataAt + size > tar.length) throw new Unreadable("the tarball ends inside an entry");
    const data = tar.subarray(dataAt, dataAt + size);
    at = dataAt + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "x" || type === "g") {
      const records = paxRecords(data);
      for (const [key, value] of records) (type === "g" ? global : local).set(key, value);
      continue;
    }
    if (type === "L" || type === "K") {
      const text = data.toString("utf8").replace(/\0+$/, "");
      if (type === "L") longName = text;
      else longLink = text;
      continue;
    }

    const ustar = field(header, 257, 6) === "ustar";
    const prefix = ustar ? field(header, 345, 155) : "";
    const headerName = prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`;
    const name = local.get("path") ?? longName ?? global.get("path") ?? headerName;
    const link = local.get("linkpath") ?? longLink ?? global.get("linkpath") ?? null;
    local = new Map();
    longName = null;
    longLink = null;

    const stripped = name.startsWith("package/") ? name.slice("package/".length) : null;
    const rel = stripped === null ? null : stripped === "" ? "" : safePath(stripped);
    if (rel === null) {
      found.push(unsafe(name, "outside the package/ root"));
      continue;
    }
    if (type === "5") {
      if (link !== null) found.push(unsafe(name, "a directory with a link path"));
      continue;
    }
    if (type !== "0" && type !== "\0" && type !== "7") {
      found.push(unsafe(name, `tar type ${JSON.stringify(type)} is not a regular file or directory`));
      continue;
    }
    if (link !== null) {
      found.push(unsafe(name, "a regular file with a link path"));
      continue;
    }
    if (rel === "node_modules" || rel.startsWith("node_modules/")) {
      skipped++;
      continue;
    }
    if (files.has(rel)) {
      found.push(unsafe(name, "a second entry for the same path"));
      continue;
    }
    files.set(rel, Buffer.from(data));
  }
  return { files, unsafe: found, skipped };
}
