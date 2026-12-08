// The release-source check: what a candidate package would publish, against
// the policy (policy.ts). Each rule reports findings; notes are logged and
// never fail. Only the candidate's top-level package.json and
// package-lock.json are manifests: a nested one (a test fixture, anything
// under dist/) is content, scanned by the content rules only.
//
//   unapproved-source    rule 1: a URL or path the package would install or
//                        advertise that is not on an approved prefix
//   private-identity     rule 2: a deny-pattern hit in a path or a file (in
//                        a managed build's dist/, a hit in a node_modules
//                        package's preserved licence comment is a note)
//   unapproved-identity  rule 3: a person field or an e-mail address that is
//                        not approved (under dist/, e-mails are notes); in a
//                        binary, only its text-bearing metadata is swept
//                        (metadata.ts)
//   version-mismatch     rule 4: a version that is not the resolved one
//   local-path           rule 6: an absolute local path, or a source map
//                        entry outside the package
//   unsafe-entry         candidate.ts
// Rule 5, an unreadable manifest, throws Unreadable (exit 2). The report also
// lists each assets/ file with its digest, size and README licence, for the
// human check of its grant.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import semver from "semver";
import type { Candidate, Finding } from "./candidate.ts";
import { binaryMetadata } from "./metadata.ts";
import { approvedUrl, denyHitsIn, isReservedDomain, isText, parseIdentity, Unreadable, views, type Policy } from "./policy.ts";

export interface SourceOptions {
  /** The tag BB resolves, e.g. "v1.0.0", or "<prefix>v0.1.0" with tagPrefix. */
  readonly tag?: string;
  readonly tagPrefix?: string;
  /** A catalog range the tag's version must satisfy. */
  readonly range?: string;
  /**
   * "packed" (default): everything here is published, so every hit fails.
   * "managed-build": a tree built the way BB installs it; its dist/ was built
   * on the installing host and is never distributed, so a local path there is
   * a note.
   * "repo": a repository's own tree, as Git publishes it.
   * Outside dist/, "repo" and "managed-build" pass a path under a generic
   * system prefix (SYSTEM_PATH); "packed" fails it.
   */
  readonly as?: As;
}

export type As = "packed" | "managed-build" | "repo";
export const AS_MODES: readonly As[] = ["packed", "managed-build", "repo"];

export interface Note {
  readonly code: string;
  readonly file: string | null;
  readonly detail: string;
}

/** A packaged file under assets/, for the human check of its grant: rights are not judged here. */
export interface Asset {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  /** The licence cell of the README table row that names the file, or null when no row does. */
  readonly licence: string | null;
}

export interface SourceReport {
  readonly findings: Finding[];
  readonly notes: Note[];
  readonly files: number;
  readonly assets: Asset[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(candidate: Candidate, file: string): Record<string, Json> | null {
  const bytes = candidate.files.get(file);
  if (bytes === undefined) return null;
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Unreadable(`${file} is not JSON: ${(error as Error).message}`);
  }
  if (!isObject(value)) throw new Unreadable(`${file} is not a JSON object`);
  return value;
}

/** The 1-based line of the first occurrence of `needle` in a file, if any. */
function lineOf(candidate: Candidate, file: string, needle: string): number | undefined {
  const text = candidate.files.get(file)?.toString("utf8");
  if (text === undefined) return undefined;
  const at = text.indexOf(needle);
  return at === -1 ? undefined : text.slice(0, at).split("\n").length;
}

const inDist = (file: string) => file === "dist" || file.startsWith("dist/");

export function checkSources(candidate: Candidate, policy: Policy, options: SourceOptions = {}): SourceReport {
  const findings: Finding[] = [...candidate.unsafe];
  const notes: Note[] = [];
  const manifest = parseJson(candidate, "package.json");
  if (manifest === null) throw new Unreadable("the candidate has no package.json");
  const lock = parseJson(candidate, "package-lock.json");
  if (lock === null) notes.push({ code: "no-lockfile", file: null, detail: "the candidate has no package-lock.json" });
  if (candidate.skipped > 0) notes.push({ code: "node-modules-skipped", file: "node_modules", detail: `${candidate.skipped} files, never packed` });

  findings.push(...sourceRule(candidate, policy, manifest, lock));
  const deny = denyRule(candidate, policy, options.as ?? "packed");
  findings.push(...deny.findings);
  notes.push(...deny.notes);
  const identity = identityRule(candidate, policy, manifest);
  findings.push(...identity.findings);
  notes.push(...identity.notes);
  findings.push(...versionRule(candidate, manifest, lock, options));
  const local = localPathRule(candidate, policy, options.as ?? "packed");
  findings.push(...local.findings);
  notes.push(...local.notes);
  return { findings, notes, files: candidate.files.size, assets: assets(candidate) };
}

/** Each assets/ file with its digest, size, and licence from the README's `| \`assets/…\` | what | licence | source |` row. */
function assets(candidate: Candidate): Asset[] {
  const rows = new Map<string, string>();
  for (const line of (candidate.files.get("README.md")?.toString("utf8") ?? "").split("\n")) {
    const cells = line.split("|").map((cell) => cell.trim());
    const named = /^`(assets\/[^`]+)`$/.exec(cells[1] ?? "");
    if (named !== null && cells.length >= 6 && cells[3] !== "") rows.set(named[1]!, cells[3]!);
  }
  return [...candidate.files]
    .filter(([path]) => path.startsWith("assets/"))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([path, bytes]) => ({ path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, licence: rows.get(path) ?? null }));
}

// ---- Rule 1: sources ------------------------------------------------------------

/** A path spec ("file:", "link:", a lockfile link) stays inside the package. */
function insidePackage(from: string, target: string): boolean {
  if (target.startsWith("/") || /^[A-Za-z]:[\\/]/.test(target)) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(from), target));
  return resolved !== ".." && !resolved.startsWith("../");
}

const GIT_HOSTS: Record<string, string> = { github: "https://github.com/", gitlab: "https://gitlab.com/", bitbucket: "https://bitbucket.org/", gist: "https://gist.github.com/" };

/**
 * The URL a dependency spec, repository field or shorthand points at, or null
 * when it is a registry version, range or tag (the lockfile then says where it
 * resolved). `path` for file:/link: specs.
 */
export function specTarget(spec: string): { url: string } | { path: string } | null {
  const value = spec.trim();
  if (value.startsWith("npm:")) return null;
  const pathSpec = /^(file|link):(.*)$/.exec(value);
  if (pathSpec !== null) return { path: pathSpec[2]! };
  const host = /^(github|gitlab|bitbucket|gist):(.+)$/.exec(value);
  if (host !== null) return { url: `${GIT_HOSTS[host[1]!]!}${host[2]!.replace(/\.git$/, "")}` };
  if (/^(git\+)?(https?|ssh|git|file):/.test(value) || /^git@/.test(value)) return { url: value.replace(/^git\+/, "") };
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(#.*)?$/.test(value)) return { url: `https://github.com/${value.replace(/#.*$/, "")}` };
  if (/^[./~]/.test(value)) return { path: value };
  return null;
}

function sourceRule(candidate: Candidate, policy: Policy, manifest: Record<string, Json>, lock: Record<string, Json> | null): Finding[] {
  const findings: Finding[] = [];
  const refuse = (file: string, where: string, value: string, why = "not on an approved source") =>
    findings.push({ code: "unapproved-source", file, line: lineOf(candidate, file, JSON.stringify(value)) ?? lineOf(candidate, file, value), detail: `${where}: ${value} (${why})` });
  const judge = (file: string, where: string, value: string) => {
    const target = specTarget(value);
    if (target === null) return;
    if ("path" in target) {
      if (!insidePackage(file, target.path)) refuse(file, where, value, "a path outside the package");
    } else if (!approvedUrl(target.url, policy.sources)) refuse(file, where, value);
  };

  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const deps = manifest[field];
    if (isObject(deps)) for (const [name, spec] of Object.entries(deps)) if (typeof spec === "string") judge("package.json", `${field}.${name}`, spec);
  }
  const overrides = (value: Json, where: string) => {
    if (typeof value === "string") judge("package.json", where, value);
    else if (isObject(value)) for (const [key, inner] of Object.entries(value)) overrides(inner, `${where}.${key}`);
  };
  if (manifest.overrides !== undefined) overrides(manifest.overrides, "overrides");

  const url = (value: Json | undefined): string | null => (typeof value === "string" ? value : isObject(value) && typeof value.url === "string" ? value.url : null);
  const repository = url(manifest.repository);
  if (repository !== null) judge("package.json", "repository", repository);
  for (const field of ["homepage", "bugs"]) {
    const value = url(manifest[field]);
    if (value !== null && !approvedUrl(value, policy.sources)) refuse("package.json", field, value);
  }
  for (const value of Array.isArray(manifest.funding) ? manifest.funding : [manifest.funding]) {
    const link = url(value);
    if (link !== null && !approvedUrl(link, policy.sources)) refuse("package.json", "funding", link);
  }
  const registry = isObject(manifest.publishConfig) ? manifest.publishConfig.registry : undefined;
  if (typeof registry === "string" && !approvedUrl(registry, policy.sources)) refuse("package.json", "publishConfig.registry", registry);

  if (lock !== null) {
    const entry = (key: string, value: Json) => {
      if (!isObject(value) || typeof value.resolved !== "string") return;
      const resolved = value.resolved;
      const where = `${key === "" ? "(root)" : key}.resolved`;
      if (value.link === true || /^(file|link):/.test(resolved) || !/^[a-z][a-z0-9+.-]*:/i.test(resolved)) {
        if (!insidePackage("package-lock.json", resolved.replace(/^(file|link):/, ""))) refuse("package-lock.json", where, resolved, "a path outside the package");
      } else if (!approvedUrl(resolved.replace(/^git\+/, ""), policy.sources)) refuse("package-lock.json", where, resolved);
    };
    if (isObject(lock.packages)) for (const [key, value] of Object.entries(lock.packages)) entry(key, value);
    const v1 = (deps: Json | undefined, at: string) => {
      if (!isObject(deps)) return;
      for (const [name, value] of Object.entries(deps)) {
        entry(`${at}${name}`, value);
        if (isObject(value)) v1(value.dependencies, `${at}${name}>`);
      }
    };
    v1(lock.dependencies, "dependencies.");
  }

  for (const [file, bytes] of candidate.files) {
    if (posix.basename(file) !== ".npmrc") continue;
    bytes
      .toString("utf8")
      .split(/\r?\n/)
      .forEach((line, i) => {
        const match = /^\s*(@[^:\s]+:)?registry\s*=\s*(\S+)\s*$/.exec(line);
        if (match !== null && !approvedUrl(match[2]!, policy.sources)) findings.push({ code: "unapproved-source", file, line: i + 1, detail: `${match[1] ?? ""}registry: ${match[2]} (not on an approved source)` });
      });
  }
  return findings;
}

// ---- Rule 2: deny patterns ------------------------------------------------------

function denyRule(candidate: Candidate, policy: Policy, as: As): { findings: Finding[]; notes: Note[] } {
  const findings: Finding[] = [];
  const notes: Note[] = [];
  for (const [file, original] of candidate.files) {
    for (const hit of denyHitsIn(Buffer.from(file), policy.deny)) findings.push({ code: "private-identity", file, detail: `the path matches a deny pattern: ${hit.match}` });
    let bytes = original;
    if (as === "managed-build" && inDist(file) && isText(original)) {
      const excused = packageLicenceComments(candidate, file, original.toString("utf8"));
      for (const { pkg, path, comment } of excused.comments) {
        const matches = [...new Set(denyHitsIn(Buffer.from(comment), policy.deny).map((hit) => hit.match))];
        if (matches.length > 0) notes.push({ code: "licence-comment", file, detail: `${pkg} (${path}): ${matches.join(", ")} in its preserved licence comment, built on the installing host` });
      }
      bytes = Buffer.from(excused.rest);
    }
    for (const hit of denyHitsIn(bytes, policy.deny)) findings.push({ code: "private-identity", file, line: hit.encoding === "utf8" ? hit.line : undefined, detail: `${hit.encoding}: ${hit.match}` });
  }
  return { findings, notes };
}

/**
 * esbuild's block of preserved licence comments, `<path>:` then the comment,
 * indented, per source: only at the end of the file, before at most a
 * sourceMappingURL line, and with no comment end inside it, so a
 * block-shaped comment anywhere else is never read as one.
 */
const LICENCE_BLOCK = /\/\*! Bundled license information:\n((?:(?!\*\/)[\s\S])*)\n\*\/\n?(?:\/\/# sourceMappingURL=[^\n]*\n?)?$/;

/**
 * The licence comments a node_modules package preserved in a managed build's
 * dist/, which was built on the installing host and is never distributed: a
 * deny hit in one is a note naming the package, not a failure. Each is an
 * entry of esbuild's end-of-file block whose path the file's source map
 * lists under node_modules/. The block names a package's file with
 * everything up to node_modules/ removed, so the map decides: without it, or
 * for the candidate's own code, an entry is not excused. `rest` is the text
 * with the excused comments blanked, line breaks kept, so every other hit
 * keeps its line. An inline /*! comment names no source and is never
 * excused.
 */
function packageLicenceComments(candidate: Candidate, file: string, text: string): { comments: { pkg: string; path: string; comment: string }[]; rest: string } {
  const comments: { pkg: string; path: string; comment: string }[] = [];
  const sources = mapSources(candidate, file);
  if (sources.length === 0) return { comments, rest: text };
  const blank: [number, number][] = [];
  const block = LICENCE_BLOCK.exec(text);
  if (block !== null) {
    let at = block.index + block[0].indexOf("\n") + 1;
    let entry: { path: string; start: number; end: number } | null = null;
    const close = () => {
      if (entry === null || entry.end <= entry.start) return;
      const fromPackage = sources.some((source) => source === `node_modules/${entry!.path}` || source.endsWith(`/node_modules/${entry!.path}`));
      if (fromPackage) {
        comments.push({ pkg: packageOf(entry.path), path: entry.path, comment: text.slice(entry.start, entry.end) });
        blank.push([entry.start, entry.end]);
      }
    };
    for (const line of block[1]!.split("\n")) {
      const header = /^(\S.*):$/.exec(line);
      if (header !== null) {
        close();
        entry = { path: header[1]!, start: at + line.length + 1, end: at + line.length + 1 };
      } else if (entry !== null && line.startsWith("  ")) entry.end = at + line.length;
      at += line.length + 1;
    }
    close();
  }
  let rest = text;
  for (const [start, end] of blank.reverse()) rest = rest.slice(0, start) + rest.slice(start, end).replace(/[^\n]/g, " ") + rest.slice(end);
  return { comments, rest };
}

/** The sources a file's sibling source map lists, without any scheme, relative to the candidate root where they resolve inside it. */
function mapSources(candidate: Candidate, file: string): string[] {
  const bytes = candidate.files.get(`${file}.map`);
  if (bytes === undefined) return [];
  try {
    const map: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isObject(map) || !Array.isArray(map.sources)) return [];
    return map.sources.filter((s): s is string => typeof s === "string").map((s) => posix.normalize(posix.join(posix.dirname(file), withoutScheme(s).replace(/\\/g, "/"))));
  } catch {
    return [];
  }
}

/** `undici/lib/x.js` → `undici`; `@scope/pkg/lib/x.js` → `@scope/pkg`. */
const packageOf = (path: string) => path.split("/").slice(0, path.startsWith("@") ? 2 : 1).join("/");

// ---- Rule 3: identities ---------------------------------------------------------

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g;
/** File extensions that follow an "@" in asset names ("icon@2x.png"): not a domain. */
const ASSET_SUFFIX = /\.(png|jpe?g|gif|webp|avif|svg|ico|mp4|webm|woff2?|ttf|otf|js|mjs|cjs|ts|tsx|css|json|map|md)$/i;

/** "Name <email> (url)" or { name, email } as "Name <email>" (or "Name" without an e-mail). */
export function personOf(value: Json): string | null {
  if (typeof value === "string") {
    const match = /^\s*([^<(]*?)\s*(?:<([^>]*)>)?\s*(?:\([^)]*\))?\s*$/.exec(value);
    if (match === null) return value.trim();
    return match[2] ? `${match[1]} <${match[2]}>` : match[1]!;
  }
  if (isObject(value) && typeof value.name === "string") return typeof value.email === "string" ? `${value.name} <${value.email}>` : value.name;
  return null;
}

function identityRule(candidate: Candidate, policy: Policy, manifest: Record<string, Json>): { findings: Finding[]; notes: Note[] } {
  const findings: Finding[] = [];
  const notes: Note[] = [];
  const approved = policy.identities.map((identity) => parseIdentity(identity)!);
  const approvedEmails = new Set([...approved.map((a) => a.email.toLowerCase()), ...policy.allowEmails.map((e) => e.toLowerCase())]);
  const approvedNames = new Set(approved.map((a) => a.name));

  const people: [string, Json][] = [];
  if (manifest.author !== undefined) people.push(["author", manifest.author]);
  for (const field of ["contributors", "maintainers"]) {
    const list = manifest[field];
    if (Array.isArray(list)) list.forEach((person, i) => people.push([`${field}[${i}]`, person]));
  }
  for (const [where, value] of people) {
    const person = personOf(value);
    if (person === null) continue;
    const parsed = parseIdentity(person);
    const ok = parsed === null ? approvedNames.has(person) : policy.identities.includes(person);
    if (!ok) findings.push({ code: "unapproved-identity", file: "package.json", line: lineOf(candidate, "package.json", `"${where.replace(/\[\d+\]$/, "")}"`), detail: `${where}: ${person}` });
  }

  const distEmails = new Map<string, number>();
  for (const [file, bytes] of candidate.files) {
    const seen = new Set<string>();
    for (const text of emailTexts(file, bytes, notes)) {
      for (const match of text.matchAll(EMAIL)) {
        const email = match[0];
        const domain = match[1]!;
        if (isReservedDomain(domain) || ASSET_SUFFIX.test(email) || approvedEmails.has(email.toLowerCase()) || seen.has(email)) continue;
        // A versioned id and its field ("table@1.colour") is not an address: some label besides the last must hold a letter.
        if (!domain.split(".").slice(0, -1).some((label) => /[A-Za-z]/.test(label))) continue;
        // URL user info ("https://user:token@host", "ssh://git@host") and scp-style "git@host:path" are not addresses; rule 1 judges URLs.
        const before = text.slice(Math.max(0, match.index - 200), match.index);
        if (/\/\/[^\s/@]*:?$/.test(before) || text[match.index + email.length] === ":") continue;
        seen.add(email);
        if (inDist(file)) distEmails.set(email, (distEmails.get(email) ?? 0) + 1);
        else findings.push({ code: "unapproved-identity", file, line: isText(bytes) ? text.slice(0, match.index).split("\n").length : undefined, detail: `an e-mail address not approved: ${email}` });
      }
    }
  }
  for (const [email, files] of distEmails) notes.push({ code: "dist-email", file: "dist", detail: `${email} in ${files} built file(s)` });
  return { findings, notes };
}

/**
 * The text rule 3 sweeps for addresses: a text file whole, and of a binary
 * only its text-bearing metadata (metadata.ts), never its payload. Random
 * bytes in a video frame or a glyph outline can read as an address. Rule 2
 * still reads every byte.
 */
function emailTexts(file: string, bytes: Buffer, notes: Note[]): string[] {
  if (isText(bytes)) return [bytes.toString("utf8")];
  const metadata = binaryMetadata(bytes);
  if (metadata.format === null) notes.push({ code: "email-sweep", file, detail: "an unknown binary format: only its XMP packets were read for e-mail addresses" });
  else if (metadata.stopped !== undefined) notes.push({ code: "email-sweep", file, detail: `${metadata.format}: read in part: ${metadata.stopped}` });
  return metadata.texts;
}

// ---- Rule 4: versions -----------------------------------------------------------

function versionRule(candidate: Candidate, manifest: Record<string, Json>, lock: Record<string, Json> | null, options: SourceOptions): Finding[] {
  const findings: Finding[] = [];
  const mismatch = (file: string, detail: string) => findings.push({ code: "version-mismatch", file, detail });
  const version = typeof manifest.version === "string" ? manifest.version : null;
  if (version === null || semver.valid(version) === null) mismatch("package.json", `version is not valid semver: ${JSON.stringify(manifest.version ?? null)}`);

  let resolved = version;
  if (options.tag !== undefined) {
    const prefix = options.tagPrefix ?? "";
    const rest = options.tag.startsWith(prefix) ? options.tag.slice(prefix.length) : null;
    const tagged = rest !== null && rest.startsWith("v") && semver.valid(rest.slice(1)) === rest.slice(1) ? rest.slice(1) : null;
    if (tagged === null) mismatch("package.json", `the tag ${options.tag} is not ${prefix}v<semver>`);
    else {
      resolved = tagged;
      if (version !== tagged) mismatch("package.json", `version ${version} is not the tag's ${tagged}`);
    }
  }
  if (options.range !== undefined && resolved !== null && semver.valid(resolved) !== null && !semver.satisfies(resolved, options.range)) {
    mismatch("package.json", `${resolved} does not satisfy the range ${options.range}`);
  }
  if (resolved === null) return findings;

  if (lock !== null) {
    if (lock.version !== resolved) mismatch("package-lock.json", `version ${JSON.stringify(lock.version ?? null)} is not ${resolved}`);
    const root = isObject(lock.packages) ? lock.packages[""] : undefined;
    if (isObject(root) && root.version !== resolved) mismatch("package-lock.json", `packages[""].version ${JSON.stringify(root.version ?? null)} is not ${resolved}`);
    if (lock.name !== manifest.name) mismatch("package-lock.json", `name ${JSON.stringify(lock.name ?? null)} is not the package's ${JSON.stringify(manifest.name ?? null)}`);
  }
  const meta = candidate.files.has("dist/app.meta.json") ? parseJson(candidate, "dist/app.meta.json") : null;
  if (meta !== null && meta.pluginVersion !== resolved) mismatch("dist/app.meta.json", `pluginVersion ${JSON.stringify(meta.pluginVersion ?? null)} is not ${resolved}`);
  return findings;
}

// ---- Rule 6: local paths --------------------------------------------------------

/**
 * A path under a user or build root, bare or in a file:// URL. System paths
 * (/etc, /usr, /proc) are not local data and pass. The roots are written
 * without their slashes here so this file does not match itself.
 */
const LOCAL_ROOTS = ["home", "Users", "root", "srv", "tmp", "private", "mnt", "media"];
/**
 * Generic system prefixes. A path under one names no person or host, so in a
 * repository's own files (--as repo, and a managed build outside dist/) it is
 * no finding; a packed candidate and every source map keep the strict rule,
 * since a build directory can sit anywhere.
 */
const SYSTEM_PATH = /^(?:file:\/\/)?\/(?:tmp|var\/tmp|etc|usr|dev|proc)\//;
const LOCAL_PATH = new RegExp(`(?:^|[^A-Za-z0-9_.~-])((?:file://)?/(?:${LOCAL_ROOTS.join("|")})/[^\\s"'\`<>()\\[\\]{},;]+|/var/folders/[^\\s"'\`<>()\\[\\]{},;]+|[A-Za-z]:\\\\Users\\\\[^\\s"'\`<>]*)`, "g");

/**
 * A source map entry without its "scheme:" namespace: BB's builder writes
 * "bb-zod-locale-stub:<path>". A file:// URL keeps its path; any other
 * "scheme://" is a namespace, and what follows it is read as written.
 */
const withoutScheme = (entry: string) => {
  if (/^[A-Za-z]:[\\/]/.test(entry)) return entry;
  if (/^file:\/\//i.test(entry)) return entry.slice("file://".length);
  return entry.replace(/^[A-Za-z][A-Za-z0-9+.-]*:(\/\/)?/, "");
};

function localPathRule(candidate: Candidate, policy: Policy, as: As): { findings: Finding[]; notes: Note[] } {
  const findings: Finding[] = [];
  const notes: Note[] = [];
  // A managed build's dist/ gets one note per file and kind: a map can name dozens of entries.
  const built = new Map<string, { file: string; kind: string; first: string; count: number }>();
  const report = (file: string, kind: string, entry: string, line?: number) => {
    if (as !== "managed-build" || !inDist(file)) {
      findings.push({ code: "local-path", file, line, detail: `${kind}${entry}` });
      return;
    }
    const key = `${file}\0${kind}`;
    const seen = built.get(key);
    if (seen === undefined) built.set(key, { file, kind, first: entry, count: 1 });
    else seen.count++;
  };
  for (const [file, bytes] of candidate.files) {
    if (file.endsWith(".map")) {
      let map: unknown = null;
      try {
        map = JSON.parse(bytes.toString("utf8"));
      } catch {
        // not JSON: scanned as text below
      }
      if (isObject(map)) {
        const root = typeof map.sourceRoot === "string" ? map.sourceRoot : "";
        const entries = [...(root === "" ? [] : [["sourceRoot", root]]), ...(Array.isArray(map.sources) ? map.sources : []).filter((s): s is string => typeof s === "string").map((s) => ["sources", s])];
        for (const [where, entry] of entries) {
          const bare = withoutScheme(entry!);
          const joined = where === "sources" && root !== "" && !bare.startsWith("/") ? posix.join(withoutScheme(root), bare) : bare;
          if (joined.startsWith("/") || /^[A-Za-z]:[\\/]/.test(joined)) report(file, `${where}: an absolute path: `, entry!);
          else if (!insidePackage(file, joined)) report(file, `${where}: outside the package: `, entry!);
        }
        continue;
      }
    }
    for (const { encoding, text } of views(bytes)) {
      for (const match of text.matchAll(LOCAL_PATH)) {
        const path = match[1]!;
        if (as !== "packed" && !inDist(file) && SYSTEM_PATH.test(path)) continue;
        const allowed = policy.allowPaths.find((a) => a.file === file && (path === a.path || path.startsWith(`${a.path}/`)));
        if (allowed !== undefined) {
          notes.push({ code: "allowed-path", file, detail: `${path} (allowed: ${allowed.path})` });
          continue;
        }
        report(file, encoding === "utf8" ? "" : `${encoding}: `, path, encoding === "utf8" ? text.slice(0, match.index).split("\n").length : undefined);
      }
    }
  }
  for (const { file, kind, first, count } of built.values()) {
    notes.push({ code: "local-path", file, detail: `${kind}${first}${count > 1 ? ` and ${count - 1} more` : ""} (built on the installing host)` });
  }
  return { findings, notes };
}
