// The raw-object history scan for a release: what would be published from a
// repository, read from the objects themselves.
//
// Scope: the refs to publish (--ref; default every branch and tag). Every
// other ref in the repository (notes, remote-tracking refs, stash, replace
// refs, a detached HEAD) is an "out-of-scope-ref" finding, so the scan only
// passes on a repository that holds exactly what is pushed, and the publish
// step pushes those refs by name, never --mirror.
//
// Every git call runs with GIT_NO_REPLACE_OBJECTS=1, so a replaced object is
// read as it is stored. A shallow repository, or one with info/grafts, cannot
// show its whole history and stops the scan (Unreadable, exit 2).
//
// What it checks, over every object reachable from the scope:
//   unapproved-identity  author, committer and tagger, on commits, annotated
//                        tags (through tag-of-tag chains) and the tags a
//                        merge embeds (mergetag), as the exact "Name <email>"
//                        against the approved list
//   private-identity     the deny patterns over every blob (UTF-8; latin-1 and
//                        UTF-16 for binaries), every tree entry name, and
//                        every commit and tag message. Content added while
//                        committing a merge is in a blob like any other.
// Notes (never failures): each signature (gpgsig, gpgsig-sha256, a signed tag
// message) with its type and key, and the scanned tips for the push command.
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Finding } from "./candidate.ts";
import { denyHits, denyHitsIn, Unreadable, type DenyPattern } from "./policy.ts";
import type { Note } from "./sources.ts";

export interface HistoryOptions {
  readonly repo: string;
  /** Full ref names to publish; default every refs/heads/* and refs/tags/*. */
  readonly refs?: readonly string[];
  readonly identities: readonly string[];
  readonly deny: readonly DenyPattern[];
}

export interface HistoryReport {
  readonly findings: Finding[];
  readonly notes: Note[];
  /** Each scanned ref and the object it names, for the push command and the log. */
  readonly scope: { ref: string; oid: string }[];
  readonly counts: { commits: number; tags: number; trees: number; blobs: number };
}

const ENV = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };

function git(repo: string, args: string[], options: ExecFileSyncOptions = {}): Buffer {
  return execFileSync("git", ["-C", repo, ...args], { env: ENV, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"], ...options }) as Buffer;
}
const gitText = (repo: string, args: string[]) => git(repo, args).toString("utf8").trim();

export interface RawObject {
  readonly oid: string;
  readonly type: string;
  readonly data: Buffer;
}

/** Objects by id through one `cat-file --batch`. */
export function readObjects(repo: string, oids: readonly string[]): RawObject[] {
  if (oids.length === 0) return [];
  const out = git(repo, ["cat-file", "--batch"], { input: `${oids.join("\n")}\n` });
  const objects: RawObject[] = [];
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    const [oid, type, size] = out.subarray(at, eol).toString("utf8").split(" ");
    if (type === "missing" || size === undefined) throw new Unreadable(`object ${oid} is missing`);
    const start = eol + 1;
    objects.push({ oid: oid!, type: type!, data: out.subarray(start, start + Number(size)) });
    at = start + Number(size) + 1;
  }
  return objects;
}

export interface Header {
  readonly key: string;
  readonly value: string;
}

/** A commit's or tag's headers (continuation lines joined with "\n") and message, decoded per its encoding header. */
export function parseObject(data: Buffer): { headers: Header[]; message: string } {
  const split = data.indexOf("\n\n");
  const headBytes = split === -1 ? data : data.subarray(0, split);
  const body = split === -1 ? Buffer.alloc(0) : data.subarray(split + 2);
  const encoding = /^encoding (.+)$/m.exec(headBytes.toString("latin1"))?.[1]?.trim();
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(encoding ?? "utf-8");
  } catch {
    decoder = new TextDecoder("utf-8");
  }
  const headers: Header[] = [];
  for (const line of decoder.decode(headBytes).split("\n")) {
    if (line.startsWith(" ") && headers.length > 0) {
      const last = headers.pop()!;
      headers.push({ key: last.key, value: `${last.value}\n${line.slice(1)}` });
    } else {
      const space = line.indexOf(" ");
      headers.push(space === -1 ? { key: line, value: "" } : { key: line.slice(0, space), value: line.slice(space + 1) });
    }
  }
  return { headers, message: decoder.decode(body) };
}

/** "Name <email> 1700000000 +0000" without its timestamp. */
export const identityOf = (value: string) => value.replace(/ -?\d+ [+-]\d{4}$/, "");

/** A tree's entries: name and object id. */
export function treeEntries(data: Buffer, oidBytes: number): { mode: string; name: Buffer; oid: string }[] {
  const entries: { mode: string; name: Buffer; oid: string }[] = [];
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const nul = data.indexOf(0, space);
    if (space === -1 || nul === -1 || nul + 1 + oidBytes > data.length) throw new Unreadable("a tree object is malformed");
    entries.push({ mode: data.subarray(at, space).toString("latin1"), name: data.subarray(space + 1, nul), oid: data.subarray(nul + 1, nul + 1 + oidBytes).toString("hex") });
    at = nul + 1 + oidBytes;
  }
  return entries;
}

// ---- Signatures -----------------------------------------------------------------

const ARMOR = /-----BEGIN (PGP SIGNATURE|SSH SIGNATURE|SIGNED MESSAGE)-----\n([\s\S]*?)-----END \1-----/;

/** The body of an armored block as bytes: armor headers and the OpenPGP checksum line dropped. */
function dearmor(body: string): Buffer {
  const lines = body.split("\n");
  const blank = lines.indexOf("");
  const data = (blank !== -1 && lines.slice(0, blank).every((l) => /^[A-Za-z-]+: /.test(l)) ? lines.slice(blank + 1) : lines).filter((l) => l !== "" && !l.startsWith("="));
  return Buffer.from(data.join(""), "base64");
}

/** An SSH signature's key, as ssh-keygen prints it ("SHA256:…"), or null. */
export function sshKeyOf(sig: Buffer): string | null {
  if (sig.length < 14 || sig.subarray(0, 6).toString("latin1") !== "SSHSIG") return null;
  const length = sig.readUInt32BE(10);
  if (14 + length > sig.length) return null;
  const key = sig.subarray(14, 14 + length);
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** An OpenPGP signature packet's issuer: its fingerprint (subpacket 33) or key id (16), in hex, or null. */
export function pgpIssuerOf(packet: Buffer): string | null {
  if (packet.length < 2) return null;
  const tagByte = packet[0]!;
  let at: number;
  let length: number;
  if ((tagByte & 0x40) !== 0) {
    // new format
    if ((tagByte & 0x3f) !== 2) return null;
    const first = packet[1]!;
    if (first < 192) [length, at] = [first, 2];
    else if (first < 224) [length, at] = [((first - 192) << 8) + packet[2]! + 192, 3];
    else if (first === 255) [length, at] = [packet.readUInt32BE(2), 6];
    else return null;
  } else {
    if (((tagByte >> 2) & 0x0f) !== 2) return null;
    const type = tagByte & 0x03;
    if (type === 0) [length, at] = [packet[1]!, 2];
    else if (type === 1) [length, at] = [packet.readUInt16BE(1), 3];
    else if (type === 2) [length, at] = [packet.readUInt32BE(1), 5];
    else return null;
  }
  const body = packet.subarray(at, at + length);
  const version = body[0];
  if (version === 3) return body.length >= 15 ? body.subarray(7, 15).toString("hex") : null;
  if (version !== 4 && version !== 5 && version !== 6) return null;
  const subpackets = (from: number, size: number) => {
    const found: { type: number; data: Buffer }[] = [];
    let i = from;
    while (i < from + size) {
      const b = body[i]!;
      let len: number;
      if (b < 192) [len, i] = [b, i + 1];
      else if (b < 255) [len, i] = [((b - 192) << 8) + body[i + 1]! + 192, i + 2];
      else [len, i] = [body.readUInt32BE(i + 1), i + 5];
      found.push({ type: body[i]! & 0x7f, data: body.subarray(i + 1, i + len) });
      i += len;
    }
    return found;
  };
  const wide = version === 6 ? 4 : 2;
  const hashedSize = wide === 4 ? body.readUInt32BE(4) : body.readUInt16BE(4);
  const hashed = subpackets(4 + wide, hashedSize);
  const unhashedAt = 4 + wide + hashedSize;
  const unhashedSize = wide === 4 ? body.readUInt32BE(unhashedAt) : body.readUInt16BE(unhashedAt);
  const all = [...hashed, ...subpackets(unhashedAt + wide, unhashedSize)];
  const fingerprint = all.find((s) => s.type === 33);
  if (fingerprint !== undefined) return fingerprint.data.subarray(1).toString("hex");
  const keyId = all.find((s) => s.type === 16);
  return keyId === undefined ? null : keyId.data.toString("hex");
}

/** A signature's type and key, from an armored block. */
export function signatureOf(text: string): { type: string; key: string | null } | null {
  const match = ARMOR.exec(text);
  if (match === null) return null;
  if (match[1] === "SIGNED MESSAGE") return { type: "X.509", key: null };
  const bytes = dearmor(match[2]!);
  return match[1] === "SSH SIGNATURE" ? { type: "SSH", key: sshKeyOf(bytes) } : { type: "OpenPGP", key: pgpIssuerOf(bytes) };
}

// ---- The scan -------------------------------------------------------------------

export function scanHistory(options: HistoryOptions): HistoryReport {
  const { repo } = options;
  try {
    gitText(repo, ["rev-parse", "--git-dir"]);
  } catch {
    throw new Unreadable(`${repo} is not a git repository`);
  }
  if (gitText(repo, ["rev-parse", "--is-shallow-repository"]) === "true") throw new Unreadable(`${repo} is a shallow clone: its history is incomplete`);
  const common = gitText(repo, ["rev-parse", "--git-common-dir"]);
  if (existsSync(join(isAbsolute(common) ? common : join(repo, common), "info", "grafts"))) throw new Unreadable(`${repo} has info/grafts, which rewrite its history`);
  const oidBytes = gitText(repo, ["rev-parse", "--show-object-format"]) === "sha256" ? 32 : 20;

  const findings: Finding[] = [];
  const notes: Note[] = [];
  const all = gitText(repo, ["for-each-ref", "--format=%(refname) %(objectname) %(objecttype)"])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [ref, oid, type] = line.split(" ");
      return { ref: ref!, oid: oid!, type: type! };
    });
  const wanted = options.refs ?? all.filter((r) => r.ref.startsWith("refs/heads/") || r.ref.startsWith("refs/tags/")).map((r) => r.ref);
  for (const ref of wanted) if (!all.some((r) => r.ref === ref)) throw new Unreadable(`the ref ${ref} is not in ${repo}`);
  const scope = all.filter((r) => wanted.includes(r.ref));
  for (const r of all) if (!wanted.includes(r.ref)) findings.push({ code: "out-of-scope-ref", file: null, detail: `${r.ref} (${r.type} ${r.oid}) is not scanned and must not be pushed` });
  let head: string | null = null;
  try {
    head = gitText(repo, ["symbolic-ref", "-q", "HEAD"]);
  } catch {
    head = null;
  }
  if (head === null) {
    let oid = "";
    try {
      oid = gitText(repo, ["rev-parse", "-q", "--verify", "HEAD"]);
    } catch {
      // an unborn branch
    }
    if (oid !== "") findings.push({ code: "out-of-scope-ref", file: null, detail: `HEAD is detached at ${oid}` });
  } else if (!wanted.includes(head) && all.some((r) => r.ref === head)) {
    findings.push({ code: "out-of-scope-ref", file: null, detail: `HEAD points at ${head}, which is not scanned` });
  }

  const identities = new Set(options.identities);
  const seen = new Map<string, { role: string; identity: string; count: number; first: string }>();
  const meet = (role: string, identity: string, oid: string) => {
    if (identities.has(identity)) return;
    const key = `${role}\0${identity}`;
    const entry = seen.get(key);
    if (entry === undefined) seen.set(key, { role, identity, count: 1, first: oid });
    else entry.count++;
  };
  const scanMessage = (oid: string, what: string, message: string) => {
    for (const hit of denyHits(message, options.deny)) findings.push({ code: "private-identity", file: `${oid} ${what}`, line: hit.line, detail: hit.match });
  };
  const signed = (oid: string, where: string, text: string) => {
    const signature = signatureOf(text);
    if (signature !== null) notes.push({ code: "signature", file: oid, detail: `${where}: ${signature.type}${signature.key === null ? "" : ` ${signature.key}`}` });
  };
  /** An annotated tag's tagger, message and signature; returns what it points at. */
  const readTag = (oid: string, data: Buffer, role = "tagger") => {
    const { headers, message } = parseObject(data);
    const tagger = headers.find((h) => h.key === "tagger");
    if (tagger !== undefined) meet(role, identityOf(tagger.value), oid);
    scanMessage(oid, role === "tagger" ? "tag message" : "mergetag message", message);
    signed(oid, role === "tagger" ? "tag" : role, message);
    return { object: headers.find((h) => h.key === "object")?.value ?? null, type: headers.find((h) => h.key === "type")?.value ?? null };
  };

  // Tag chains, peeled by hand from the raw objects.
  const tips = new Set<string>();
  for (const { oid, type } of scope) {
    let current = { oid, type };
    for (let depth = 0; current.type === "tag"; depth++) {
      if (depth > 64) throw new Unreadable(`a tag chain from ${oid} does not end`);
      tips.add(current.oid);
      const [tag] = readObjects(repo, [current.oid]);
      const parsed = parseObject(tag!.data).headers;
      const object = parsed.find((h) => h.key === "object")?.value;
      const objectType = parsed.find((h) => h.key === "type")?.value;
      if (object === undefined || objectType === undefined) throw new Unreadable(`the tag ${current.oid} names no object`);
      current = { oid: object, type: objectType };
    }
    tips.add(current.oid);
  }

  const listed = tips.size === 0 ? "" : git(repo, ["rev-list", "--objects", "--no-object-names", "--stdin"], { input: `${[...tips].join("\n")}\n` }).toString("utf8");
  const oids = [...new Set([...tips, ...listed.split("\n").filter(Boolean)])];
  const named = new Map<string, string>();
  if (tips.size > 0) {
    for (const line of git(repo, ["rev-list", "--objects", "--stdin"], { input: `${[...tips].join("\n")}\n` }).toString("utf8").split("\n")) {
      const space = line.indexOf(" ");
      if (space !== -1) named.set(line.slice(0, space), line.slice(space + 1));
    }
  }

  const counts = { commits: 0, tags: 0, trees: 0, blobs: 0 };
  for (const object of readObjects(repo, oids)) {
    if (object.type === "commit") {
      counts.commits++;
      const { headers, message } = parseObject(object.data);
      for (const { key, value } of headers) {
        if (key === "author" || key === "committer") meet(key, identityOf(value), object.oid);
        else if (key === "mergetag") readTag(object.oid, Buffer.from(value, "utf8"), "mergetag tagger");
        else if (key === "gpgsig" || key === "gpgsig-sha256") signed(object.oid, key, value);
      }
      scanMessage(object.oid, "commit message", message);
    } else if (object.type === "tag") {
      counts.tags++;
      readTag(object.oid, object.data);
    } else if (object.type === "tree") {
      counts.trees++;
      for (const entry of treeEntries(object.data, oidBytes)) {
        for (const hit of denyHitsIn(entry.name, options.deny)) findings.push({ code: "private-identity", file: [named.get(object.oid), entry.name.toString("utf8")].filter(Boolean).join("/"), detail: `the path matches a deny pattern: ${hit.match}` });
      }
    } else if (object.type === "blob") {
      counts.blobs++;
      for (const hit of denyHitsIn(object.data, options.deny)) {
        findings.push({ code: "private-identity", file: `${named.get(object.oid) ?? "?"} (blob ${object.oid})`, line: hit.encoding === "utf8" ? hit.line : undefined, detail: `${hit.encoding}: ${hit.match}` });
      }
    }
  }
  for (const { role, identity, count, first } of seen.values()) {
    findings.push({ code: "unapproved-identity", file: null, detail: `${role}: ${identity} (${count} object${count === 1 ? "" : "s"}, first ${first})` });
  }
  return { findings, notes, scope: scope.map(({ ref, oid }) => ({ ref, oid })), counts };
}
