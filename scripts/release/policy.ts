// The release checks' policy and the scanning they share. Every value that
// names a person, a host or a private pattern is an input: this file holds
// none. The tracker that runs the checks keeps the policy file and the
// pattern files it points at.
//
// Policy file (JSON), paths relative to the file:
//   sources      approved URL prefixes, each ending in "/"
//   identities   approved "Name <email>" identities
//   denyFiles    [{ path, caseSensitive }]: one regular expression per line,
//                "#" comments and blank lines skipped
//   allowEmails  public third-party addresses that notices may carry
//   allowPaths   ["<file>:<path>"]: a reviewed local-path placeholder in that file
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export interface DenyPattern {
  readonly source: string;
  readonly caseSensitive: boolean;
  readonly re: RegExp;
}

export interface Policy {
  readonly sources: readonly string[];
  readonly identities: readonly string[];
  readonly deny: readonly DenyPattern[];
  readonly allowEmails: readonly string[];
  readonly allowPaths: readonly { file: string; path: string }[];
}

/** A policy or candidate the checks cannot read: the run stops with exit 2 and never reports clean. */
export class Unreadable extends Error {}

/** The patterns of one pattern file, in the tracker's format. */
export function readPatterns(text: string, caseSensitive: boolean): DenyPattern[] {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*(#|$)/.test(line))
    .map((source) => {
      try {
        return { source, caseSensitive, re: new RegExp(source, caseSensitive ? "g" : "gi") };
      } catch (error) {
        throw new Unreadable(`a deny pattern is not a regular expression: ${(error as Error).message}`);
      }
    });
}

export function makePolicy(parts: Partial<Policy>): Policy {
  const sources = parts.sources ?? [];
  for (const prefix of sources) {
    if (!/^https:\/\/[^/@\s]+\/(\S*\/)?$/.test(prefix)) throw new Unreadable(`an approved source must be an https URL prefix ending in "/": ${prefix}`);
  }
  for (const identity of parts.identities ?? []) {
    if (parseIdentity(identity) === null) throw new Unreadable(`an approved identity must read "Name <email>": ${identity}`);
  }
  return { sources, identities: parts.identities ?? [], deny: parts.deny ?? [], allowEmails: parts.allowEmails ?? [], allowPaths: parts.allowPaths ?? [] };
}

export function loadPolicy(file: string): Policy {
  let raw: { sources?: string[]; identities?: string[]; denyFiles?: { path: string; caseSensitive?: boolean }[]; allowEmails?: string[]; allowPaths?: string[] };
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Unreadable(`the policy ${file} cannot be read: ${(error as Error).message}`);
  }
  const deny = (raw.denyFiles ?? []).flatMap(({ path, caseSensitive = false }) => readPatternFile(resolve(dirname(file), path), caseSensitive));
  return makePolicy({ sources: raw.sources, identities: raw.identities, deny, allowEmails: raw.allowEmails, allowPaths: (raw.allowPaths ?? []).map(parseAllowPath) });
}

/** A pattern file in the tracker's format, or Unreadable. */
export function readPatternFile(path: string, caseSensitive: boolean): DenyPattern[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Unreadable(`the pattern file ${path} cannot be read: ${(error as Error).message}`);
  }
  return readPatterns(text, caseSensitive);
}

/** "<file>:<path>" split, or Unreadable. */
export function parseAllowPath(entry: string): { file: string; path: string } {
  const at = entry.indexOf(":");
  if (at <= 0 || at === entry.length - 1) throw new Unreadable(`an allowed path reads "<file>:<path>": ${entry}`);
  return { file: entry.slice(0, at), path: entry.slice(at + 1) };
}

/** "Name <email>" split, or null. */
export function parseIdentity(identity: string): { name: string; email: string } | null {
  const match = /^(.*\S) <([^<>\s]+)>$/.exec(identity);
  return match === null ? null : { name: match[1]!, email: match[2]! };
}

/** RFC 2606 and RFC 6761 names: nobody's address can be at one. */
const RESERVED_DOMAIN = /(^|\.)(example\.(com|net|org)|example|invalid|test|localhost)$/i;
export const isReservedDomain = (domain: string) => RESERVED_DOMAIN.test(domain);

/**
 * Whether `url`, normalised, starts with an approved prefix, carries no
 * credentials and has no dot segment. Prefixes end in "/", so a longer host
 * never matches.
 */
export function approvedUrl(url: string, prefixes: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (hasDotSegments(url)) return false;
  return prefixes.some((prefix) => parsed.href.startsWith(prefix));
}

/**
 * Whether the path as written holds a "." or ".." segment, encoded or not, or
 * split by a backslash or an encoded slash: the parser would resolve it, so a
 * URL under an approved owner could name another. A malformed escape counts.
 */
function hasDotSegments(url: string): boolean {
  const path = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#\\]*([^?#]*)/.exec(url)?.[1];
  if (path === undefined) return true;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return true;
  }
  return decoded.split(/[/\\]/).some((segment) => segment === "." || segment === "..");
}

export interface Hit {
  /** 1-based line in the decoded text. */
  readonly line: number;
  readonly match: string;
  readonly encoding: Encoding;
}

export type Encoding = "utf8" | "latin1" | "utf16";

/** Text is valid UTF-8 without NUL bytes; anything else is binary. */
export function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

const utf16le = (buffer: Buffer) => buffer.subarray(0, buffer.length - (buffer.length % 2)).toString("utf16le");

/**
 * The views rules 2 and 6 scan a file in: UTF-8 for text; for binaries latin-1 (PNG
 * text and XMP are ASCII) and UTF-16 (font names are UTF-16BE). UTF-16 is read
 * little-endian from byte 0 and from byte 1: a big-endian string at an odd
 * offset reads correctly in the first and one at an even offset in the
 * second, so both byte orders are covered at both alignments.
 */
export function views(bytes: Uint8Array): { encoding: Encoding; text: string }[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isText(bytes)) return [{ encoding: "utf8", text: buffer.toString("utf8") }];
  return [
    { encoding: "latin1", text: buffer.toString("latin1") },
    { encoding: "utf16", text: utf16le(buffer) },
    { encoding: "utf16", text: utf16le(buffer.subarray(1)) },
  ];
}

const lineAt = (text: string, index: number) => {
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < index; i = text.indexOf("\n", i + 1)) line++;
  return line;
};

/** Every deny-pattern hit in `text`, at most `limit` per pattern. */
export function denyHits(text: string, deny: readonly DenyPattern[], encoding: Encoding = "utf8", limit = 20): Hit[] {
  const hits: Hit[] = [];
  for (const { re } of deny) {
    const pattern = new RegExp(re.source, re.flags);
    let n = 0;
    for (let m = pattern.exec(text); m !== null && n < limit; m = pattern.exec(text)) {
      if (m[0] === "") {
        pattern.lastIndex++;
        continue;
      }
      hits.push({ line: lineAt(text, m.index), match: m[0], encoding });
      n++;
    }
  }
  return hits;
}

/** Deny-pattern hits in a file's bytes, in every view it is read in. */
export function denyHitsIn(bytes: Uint8Array, deny: readonly DenyPattern[]): Hit[] {
  return views(bytes).flatMap(({ encoding, text }) => denyHits(text, deny, encoding));
}
