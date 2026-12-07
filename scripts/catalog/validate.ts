// The catalog validator: a marketplace.json, its icons and screenshots, and
// each package its entries install, checked before anyone adds the catalog.
//
// Two modes. `public` is the catalog committed under docs/: every URL in it is
// on the public owner's GitHub (or its Pages, or getbb.app), entries track a
// release range with the crawler's tag prefix, carry an icon file beside the
// catalog and a licence file in the package, and never list a test fixture.
// `staging` is the private development catalog generated outside the
// repository (staging.ts): its sources may be any https host and any ref, and
// its icons may be host icon names. Everything else applies to both: BB's own
// schema, unique ids, each id derived from its package name, valid versions,
// ranges and engines, a licence, the listing text equal to the package's, and
// packaged assets whose bytes are what their names say and whose licence the
// README records.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import semver from "semver";
import { sniffMedia, SNIFF_BYTES } from "../../features/background/media";
import { MAX_MEDIA_BYTES } from "../../features/background/model";
import { FONT_FORMATS, FONT_SNIFF_BYTES, MAX_FONT_FILE_BYTES, sniffFontFormat } from "../../features/fonts/format";
import { imageType, imageWidth, svgProblem, typeOfExtension, type ImageType } from "./images";
import { catalogSchema, derivePluginId, HOST_ICON_PATTERN, LIMITS, packageMarketplaceSchema, type Catalog, type Entry, type Source } from "./rules";

/** The public home of every entry the public catalog lists. */
export const PUBLIC_OWNER = "hayes0724";
export const PUBLIC_REPO = `https://github.com/${PUBLIC_OWNER}/bb-plugin-genui-next`;

export type Mode = "public" | "staging";

export type Code =
  | "json"
  | "schema"
  | "duplicate-id"
  | "private-url"
  | "author"
  | "icon"
  | "id"
  | "license"
  | "version"
  | "range"
  | "tag-prefix"
  | "source"
  | "engines"
  | "listing"
  | "theme"
  | "asset"
  | "screenshot"
  | "marketplace"
  | "fixture"
  | "package"
  | "unresolved";

export interface Finding {
  /** The entry's id, or null for the catalog as a whole. */
  entry: string | null;
  code: Code;
  message: string;
}

export interface CatalogInput {
  /** The directory holding marketplace.json and the files its relative URLs name. */
  catalogDir: string;
  /** The repository the packages live in; paths in messages are relative to it. */
  repoRoot: string;
  mode: Mode;
  /** The package directory an entry's source installs, or null when this checkout can't tell. */
  resolve: (source: Source) => string | null;
}

/** A git URL without a trailing .git or slash, for comparison. */
export const normalizeGitUrl = (url: string) => url.replace(/\/+$/, "").replace(/\.git$/, "");

/** Resolves sources in this repository's public home to directories of the checkout at `repoRoot`. */
export function homeResolver(repoRoot: string, home = PUBLIC_REPO): (source: Source) => string | null {
  return (source) => {
    if (!("git" in source) || normalizeGitUrl(source.git.url) !== normalizeGitUrl(home)) return null;
    return source.git.subdir === undefined ? repoRoot : join(repoRoot, source.git.subdir);
  };
}

/**
 * Local checkouts of the catalog's other repositories (a theme kept in its own
 * repository), as `<https git url>=<absolute directory>` pairs separated by
 * `;`. Optional: without it, those entries are reported unresolved.
 */
export const CHECKOUTS_ENV = "GENUI_CATALOG_CHECKOUTS";

/**
 * Resolves this repository's public home to the checkout at `repoRoot`, as
 * homeResolver does, and each repository CHECKOUTS_ENV maps to its checkout.
 * Throws, naming the variable, on a pair it can't read.
 */
export function catalogResolver(repoRoot: string, env: Record<string, string | undefined> = process.env): (source: Source) => string | null {
  const refuse = (message: string): never => {
    throw new Error(`${CHECKOUTS_ENV}: ${message}`);
  };
  const checkouts = new Map<string, string>();
  for (const pair of (env[CHECKOUTS_ENV] ?? "").split(";").map((part) => part.trim()).filter((part) => part !== "")) {
    const at = pair.indexOf("=");
    if (at < 0) refuse(`"${pair}" is not <git url>=<directory>`);
    const url = normalizeGitUrl(pair.slice(0, at).trim());
    const dir = pair.slice(at + 1).trim();
    if (!/^https:\/\/[^/\s]+\/\S+$/i.test(url)) refuse(`"${pair}" does not start with an https git URL`);
    if (!isAbsolute(dir)) refuse(`"${pair}" does not name an absolute directory`);
    if (url === normalizeGitUrl(PUBLIC_REPO)) refuse(`"${pair}" maps this repository, which is always the checkout being validated`);
    if (checkouts.has(url)) refuse(`${url} is mapped twice`);
    checkouts.set(url, resolvePath(dir));
  }
  const home = homeResolver(repoRoot);
  return (source) => {
    const found = home(source);
    if (found !== null || !("git" in source)) return found;
    const dir = checkouts.get(normalizeGitUrl(source.git.url));
    if (dir === undefined) return null;
    return source.git.subdir === undefined ? dir : join(dir, source.git.subdir);
  };
}

// ---- URLs and paths ----------------------------------------------------------------------------

const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>()]+/gi;
const LOCAL_PATH = /(?:^|[\s(`'"])(?:\/(?:srv|home|root|tmp|opt|var|etc|Users|mnt)\/|~\/|[A-Za-z]:\\)/;

/** Whether `url` may appear in the public catalog: https on the public owner's GitHub or Pages, or getbb.app. */
export function isPublicUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  const owner = url.pathname.split("/")[1]?.toLowerCase();
  if (host === "github.com" || host === "raw.githubusercontent.com") return owner === PUBLIC_OWNER;
  return host === `${PUBLIC_OWNER}.github.io` || host === "getbb.app";
}

/** Every string under `value` with its JSON path. */
function strings(value: unknown, path: string, out: Array<{ path: string; text: string }> = []): Array<{ path: string; text: string }> {
  if (typeof value === "string") out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((item, index) => strings(item, `${path}[${index}]`, out));
  else if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) strings(item, path === "" ? key : `${path}.${key}`, out);
  return out;
}

/** Email-like words: always private in the public catalog. */
const EMAIL = /[^\s@<>()"'`,;:]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/gi;
/**
 * Domain-like words without a scheme: labels, a dot, a final label that
 * starts with a letter, an optional port and path. Not after a slash, a dot
 * or a word character, so path segments and versions are not hosts.
 */
const BARE_HOST = /(?<![\w@./-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])(:\d+)?(\/[^\s"'<>()]*)?/gi;
/**
 * Final labels that make a word a file name, not a host (`theme.css`,
 * `README.md`, `Node.js`). Some are also top-level domains (.sh, .md), so a
 * bare host such as example.sh passes as a file name: a known gap, taken so
 * that file names in listing text are not refused.
 */
const FILE_EXTENSIONS = new Set(["svg", "png", "jpg", "jpeg", "webp", "gif", "webm", "mp4", "woff", "woff2", "ttf", "otf", "json", "md", "ts", "tsx", "js", "mjs", "cjs", "css", "txt", "lock", "yml", "yaml", "html", "sh"]);

/**
 * Addresses without a name, with or without a port: IPv4 (four parts of
 * 0-255, leading zeros allowed, not inside a longer dotted run; a four-part
 * version such as 1.2.3.4 reads as one too), localhost, and IPv6, bracketed,
 * or bare when it has "::" or all eight groups, an IPv4 tail included
 * (::ffff:10.0.0.5); times like 10:30:00 and std::vector are not addresses.
 * In this order: each match is blanked before the next pattern runs, so an
 * address counts once.
 */
const OCTET = "0*(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)";
const IPV4 = `(?:${OCTET}\\.){3}${OCTET}`;
const HEX = "[0-9a-f]{1,4}";
const ADDRESSES = [
  new RegExp(`(?<![\\w.:-])${IPV4}(?::\\d+)?(?!\\.?\\d|\\w)`, "g"),
  /(?<![\w.-])localhost(?![\w-])(?::\d+)?/gi,
  /\[[0-9a-f]*:[0-9a-f:.]*\](?::\d+)?/gi,
  new RegExp(
    `(?<![\\w:.])(?=[0-9a-f:]*[0-9a-f])(?:(?:(?:${HEX}:){6}|(?:${HEX}(?::${HEX})*)?::(?:${HEX}:)*)${IPV4}|(?:${HEX}:){7}${HEX}|(?:${HEX}(?::${HEX})*)?::(?:${HEX}(?::${HEX})*)?)(?![\\w:])`,
    "gi",
  ),
];

/** Whether a bare host word may appear in the public catalog: the same exact hosts as isPublicUrl; bare github.com alone too. */
function isPublicBareHost(host: string, port: string | undefined, path: string | undefined): boolean {
  if (port !== undefined) return false;
  const lower = host.toLowerCase();
  if (path === undefined && (lower === "github.com" || lower === "raw.githubusercontent.com")) return true;
  return isPublicUrl(`https://${host}${path ?? ""}`);
}

/** URLs off the public owner's hosts, bare hosts off them, IP addresses and localhost, emails and local filesystem paths, anywhere in `value`. */
function privateReferences(value: unknown, path: string): string[] {
  const found: string[] = [];
  for (const { path: at, text } of strings(value, path)) {
    let rest = text;
    for (const url of text.match(URL_IN_TEXT) ?? []) {
      if (!isPublicUrl(url)) found.push(`${at}: ${url}`);
      rest = rest.replace(url, " ");
    }
    for (const email of rest.match(EMAIL) ?? []) {
      found.push(`${at}: an email address`);
      rest = rest.replace(email, " ");
    }
    for (const match of rest.matchAll(BARE_HOST)) {
      const [word, host, port, tail] = match;
      const last = host!.split(".").at(-1)!.toLowerCase();
      if (port === undefined && tail === undefined && FILE_EXTENSIONS.has(last)) continue;
      if (!isPublicBareHost(host!, port, tail)) found.push(`${at}: ${word}`);
    }
    for (const pattern of ADDRESSES) {
      for (const [address] of rest.matchAll(pattern)) found.push(`${at}: ${address}`);
      rest = rest.replace(pattern, " ");
    }
    if (LOCAL_PATH.test(text)) found.push(`${at}: a local path`);
  }
  return found;
}

/** Every github.com/<public owner>/<repo> link in the repository's text files outside tests: its file and normalized repository URL. */
export function publicRepositoryLinks(repoRoot: string): Array<{ file: string; repo: string }> {
  const pattern = new RegExp(`github\\.com/${PUBLIC_OWNER}/([A-Za-z0-9._-]+)`, "gi");
  const out: Array<{ file: string; repo: string }> = [];
  const visit = (dir: string) => {
    for (const dirent of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", "dist", ".git"].includes(dirent.name)) continue;
      const path = join(dir, dirent.name);
      if (dirent.isDirectory()) visit(path);
      else if (/\.(ts|tsx|mjs|js|md|json|css|ya?ml)$/.test(dirent.name) && !/\.test\.[a-z]+$/.test(dirent.name) && dirent.name !== "package-lock.json") {
        for (const match of readFileSync(path, "utf8").matchAll(pattern)) {
          out.push({ file: relative(repoRoot, path), repo: normalizeGitUrl(`https://github.com/${PUBLIC_OWNER}/${match[1]!.replace(/[.]+$/, "")}`).toLowerCase() });
        }
      }
    }
  };
  visit(repoRoot);
  return out;
}

// ---- Files -------------------------------------------------------------------------------------

/** The real path of `location` under `root`, or why it is not a file inside it. */
function inside(root: string, location: string): { path: string } | { problem: string } {
  if (isAbsolute(location)) return { problem: "is an absolute path" };
  const path = join(root, location);
  if (!existsSync(path)) return { problem: "does not exist" };
  const real = realpathSync(path);
  const rel = relative(realpathSync(root), real);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { problem: "is outside its directory" };
  if (!statSync(real).isFile()) return { problem: "is not a file" };
  return { path: real };
}

/** Why the image at `path` breaks the rules for its use, or null. */
function imageProblem(path: string, use: { types: readonly ImageType[]; maxBytes: number; minWidth?: number }): string | null {
  const promised = typeOfExtension(path);
  if (promised === null || !use.types.includes(promised)) return `must be ${use.types.join(", ")}`;
  const bytes = readFileSync(path);
  if (bytes.length > use.maxBytes) return `is ${bytes.length} bytes; the limit is ${use.maxBytes}`;
  const actual = imageType(bytes);
  if (actual !== promised) return `holds ${actual ?? "unknown"} bytes, not ${promised}`;
  if (actual === "svg") return svgProblem(bytes);
  if (use.minWidth !== undefined) {
    const width = imageWidth(bytes, actual);
    if (width === null) return "has a header whose width can't be read";
    if (width < use.minWidth) return `is ${width} px wide; at least ${use.minWidth} px`;
  }
  return null;
}

const ICON_USE = { types: ["svg", "png", "webp"], maxBytes: LIMITS.iconBytes } as const;
const SCREENSHOT_USE = { types: ["png", "jpeg", "webp"], maxBytes: LIMITS.screenshotBytes, minWidth: LIMITS.screenshotMinWidth } as const;

const MEDIA_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
};

/** Font files a theme may ship: the font library's formats, by extension. */
const FONT_EXTENSIONS: ReadonlySet<string> = new Set(FONT_FORMATS.map((format) => `.${format}`));

/** Every path under `dir`, relative to it, without following links. */
function walk(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((dirent) => {
    const rel = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
    return dirent.isDirectory() ? walk(join(dir, dirent.name), rel) : [rel];
  });
}

/** The README's asset table: `| \`assets/…\` | what | licence | source |`, file → licence (the theme template's format). */
export function assetNotices(readme: string): Map<string, string> {
  const rows = readme
    .split("\n")
    .map((line) => /^\| `(assets\/[^`]+)` \| [^|]+ \| ([^|]+?) \| ([^|]+?) \|$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null);
  return new Map(rows.map((row) => [row[1]!, row[2]!.trim()]));
}

// ---- Packages ----------------------------------------------------------------------------------

interface Manifest {
  name?: unknown;
  version?: unknown;
  license?: unknown;
  engines?: { bb?: unknown; bbPluginSdk?: unknown };
  bb?: { name?: unknown; description?: unknown; branding?: { icon?: unknown }; themes?: Array<{ id?: unknown; css?: unknown }> };
  genuiNext?: { firstInstall?: unknown };
  bbMarketplace?: unknown;
}

const SPDX_ID = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;
/** An SPDX expression of ids joined by AND, OR and WITH, with parentheses; not UNLICENSED or "SEE LICENSE IN". */
export function isSpdxExpression(value: string): boolean {
  const tokens = value.replace(/[()]/g, " ").trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0] === "") return false;
  return tokens.every((token, index) => (index % 2 === 0 ? SPDX_ID.test(token) && token !== "UNLICENSED" : ["AND", "OR", "WITH"].includes(token)));
}
const LICENSE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "LICENCE.txt", "COPYING"];

function checkPackage(entry: Entry, dir: string, input: CatalogInput, report: (code: Code, message: string) => void): void {
  const where = relative(input.repoRoot, dir) || ".";
  const manifestPath = join(dir, "package.json");
  if (!existsSync(manifestPath)) return report("package", `${where} has no package.json`);
  let manifest: Manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  } catch (error) {
    return report("package", `${where}/package.json is not JSON (${(error as Error).message})`);
  }
  const name = typeof manifest.name === "string" ? manifest.name : "";
  if (name === "" || derivePluginId(name) !== entry.id) report("id", `the entry's id "${entry.id}" is not the id of package "${name}" (${name === "" ? "no name" : derivePluginId(name)})`);

  // Version, and the range that must select it.
  const version = typeof manifest.version === "string" && semver.valid(manifest.version) !== null ? manifest.version : null;
  if (version === null) report("version", `${where}/package.json version ${JSON.stringify(manifest.version)} is not a semver version`);
  if ("git" in entry.source && "range" in entry.source.git && version !== null && !semver.satisfies(version, entry.source.git.range)) {
    report("range", `${where} is at ${version}, which the range ${entry.source.git.range} does not select`);
  }

  // Engines.
  const engines = (["bb", "bbPluginSdk"] as const).filter((key) => {
    const range = manifest.engines?.[key];
    return typeof range !== "string" || semver.validRange(range) === null;
  });
  if (engines.length > 0) report("engines", `${where}/package.json ${engines.map((key) => `engines.${key} ${JSON.stringify(manifest.engines?.[key])}`).join(" and ")}: not a semver range`);

  // Licence: the field always; a licence file in the package itself for a public entry.
  const license = typeof manifest.license === "string" ? manifest.license : null;
  if (license === null || !isSpdxExpression(license)) report("license", `${where}/package.json license ${JSON.stringify(manifest.license)} is not an SPDX expression`);
  else if (input.mode === "public" && !LICENSE_FILES.some((file) => existsSync(join(dir, file)))) report("license", `${where} has no licence file (${LICENSE_FILES.slice(0, 3).join(", ")})`);

  // The listing text is the package's, so this catalog and the public crawler agree.
  if (entry.displayName !== manifest.bb?.name) report("listing", `displayName "${entry.displayName}" is not bb.name ${JSON.stringify(manifest.bb?.name)}`);
  if (entry.description !== manifest.bb?.description) report("listing", "description is not the package's bb.description");

  // Branding icon: a host icon name, or an SVG inside the package.
  const brandingIcon = manifest.bb?.branding?.icon;
  if (typeof brandingIcon === "string" && !HOST_ICON_PATTERN.test(brandingIcon)) {
    const file = inside(dir, brandingIcon);
    const problem = "problem" in file ? file.problem : imageProblem(file.path, { types: ["svg"], maxBytes: LIMITS.iconBytes });
    if (problem !== null) report("icon", `${where}: bb.branding.icon ${brandingIcon} ${problem}`);
  }

  // bbMarketplace, read strictly by BB.
  if (manifest.bbMarketplace !== undefined) {
    const parsed = packageMarketplaceSchema.safeParse(manifest.bbMarketplace);
    if (!parsed.success) report("marketplace", `${where}/package.json bbMarketplace: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`).join("; ")}`);
    else {
      if (parsed.data.secondaryCategories?.includes(parsed.data.category!)) report("marketplace", `${where}: secondaryCategories repeats the category`);
      for (const shot of parsed.data.screenshots ?? []) {
        const file = inside(dir, shot);
        const problem = "problem" in file ? file.problem : imageProblem(file.path, SCREENSHOT_USE);
        if (problem !== null) report("screenshot", `${where}: screenshot ${shot} ${problem}`);
      }
    }
  }

  // Palettes.
  const themes = manifest.bb?.themes ?? [];
  const ids = themes.map((theme) => theme.id).filter((id): id is string => typeof id === "string");
  for (const theme of themes) {
    const css = typeof theme.css === "string" ? inside(dir, theme.css) : { problem: "is not named" };
    if ("problem" in css) report("theme", `${where}: the CSS of palette ${JSON.stringify(theme.id)} ${css.problem}`);
  }
  const first = manifest.genuiNext?.firstInstall;
  if (first !== undefined && first !== null && (typeof first !== "string" || !ids.includes(first))) report("theme", `${where}: genuiNext.firstInstall ${JSON.stringify(first)} is not a declared palette`);

  checkAssets(dir, where, themes.length > 0, report);
}

/** Packaged assets: bytes that match their names, inside the package, and (for a theme) a licence row each. */
function checkAssets(dir: string, where: string, theme: boolean, report: (code: Code, message: string) => void): void {
  const notices = theme ? assetNotices(existsSync(join(dir, "README.md")) ? readFileSync(join(dir, "README.md"), "utf8") : "") : new Map<string, string>();
  for (const rel of walk(join(dir, "assets"))) {
    const name = `assets/${rel}`;
    const path = join(dir, name);
    if (theme && (notices.get(name) ?? "") === "") report("asset", `${where}/${name} has no licence row in the README's asset table`);
    if (lstatSync(path).isSymbolicLink()) {
      const real = existsSync(path) ? realpathSync(path) : null;
      const rel = real === null ? null : relative(realpathSync(dir), real);
      if (rel === null || rel.startsWith("..") || isAbsolute(rel)) {
        report("asset", `${where}/${name} links outside the package`);
        continue;
      }
    }
    const extension = /\.[A-Za-z0-9]+$/.exec(name)?.[0].toLowerCase() ?? "";
    const bytes = readFileSync(path);
    if (extension === ".svg") {
      const problem = svgProblem(bytes);
      if (problem !== null) report("asset", `${where}/${name} ${problem}`);
    } else if (MEDIA_MIME[extension] !== undefined) {
      const sniffed = sniffMedia(bytes.subarray(0, SNIFF_BYTES));
      if (sniffed?.mime !== MEDIA_MIME[extension]) report("asset", `${where}/${name} holds ${sniffed?.mime ?? "unknown"} bytes, not ${MEDIA_MIME[extension]}`);
      else if (bytes.length > MAX_MEDIA_BYTES) report("asset", `${where}/${name} is ${bytes.length} bytes; the limit is ${MAX_MEDIA_BYTES}`);
    } else if (FONT_EXTENSIONS.has(extension)) {
      const format = sniffFontFormat(bytes.subarray(0, FONT_SNIFF_BYTES));
      if (format !== extension.slice(1)) report("asset", `${where}/${name} holds ${format ?? "unknown"} bytes, not ${extension.slice(1)}`);
      else if (bytes.length > MAX_FONT_FILE_BYTES) report("asset", `${where}/${name} is ${bytes.length} bytes; the limit is ${MAX_FONT_FILE_BYTES}`);
    } else report("asset", `${where}/${name}: ${extension || "no extension"} is not a type themes ship (${[".svg", ...Object.keys(MEDIA_MIME), ...FONT_EXTENSIONS].join(", ")})`);
  }
  // Each preset's clip names a packaged asset.
  for (const rel of walk(join(dir, "presets")).filter((file) => file.endsWith(".json"))) {
    let preset: { clip?: { file?: unknown } | null };
    try {
      preset = JSON.parse(readFileSync(join(dir, "presets", rel), "utf8")) as typeof preset;
    } catch {
      report("asset", `${where}/presets/${rel} is not JSON`);
      continue;
    }
    const file = preset.clip?.file;
    if (typeof file !== "string") continue;
    const resolved = inside(dir, file);
    const name = file.replace(/^\.\//, "");
    if ("problem" in resolved || !name.startsWith("assets/")) report("asset", `${where}/presets/${rel}: clip.file ${file} ${"problem" in resolved ? resolved.problem : "is not under assets/"}`);
  }
}

// ---- The catalog -------------------------------------------------------------------------------

export function validateCatalog(input: CatalogInput): Finding[] {
  const findings: Finding[] = [];
  const catalogPath = join(input.catalogDir, "marketplace.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(catalogPath, "utf8"));
  } catch (error) {
    return [{ entry: null, code: "json", message: `marketplace.json is not readable JSON (${(error as Error).message})` }];
  }
  const parsed = catalogSchema.safeParse(raw);
  if (!parsed.success) {
    const plugins = (raw as { plugins?: Array<{ id?: unknown }> }).plugins;
    // A union's issues name the branch: report each issue once, under the entry it is in.
    const issues = parsed.error.issues.flatMap((issue) => (issue.code === "invalid_union" ? issue.errors.flat() : [issue]));
    const seen = new Set<string>();
    for (const issue of issues.length > 0 ? issues : parsed.error.issues) {
      const index = issue.path[0] === "plugins" && typeof issue.path[1] === "number" ? issue.path[1] : null;
      const id = index === null ? null : plugins?.[index]?.id;
      const message = `${issue.path.join(".") || "(root)"}: ${issue.message}`;
      if (seen.has(message)) continue;
      seen.add(message);
      findings.push({ entry: typeof id === "string" ? id : null, code: "schema", message });
    }
    return dedupe(findings);
  }
  const catalog: Catalog = parsed.data;

  if (input.mode === "public") {
    const { plugins: _plugins, ...rest } = raw as Record<string, unknown>;
    for (const found of privateReferences(rest, "")) findings.push({ entry: null, code: "private-url", message: found });
  }

  const seen = new Set<string>();
  catalog.plugins.forEach((entry, index) => {
    const report = (code: Code, message: string) => findings.push({ entry: entry.id, code, message: `${entry.id}: ${message}` });
    if (seen.has(entry.id)) report("duplicate-id", `plugins[${index}] repeats the id`);
    seen.add(entry.id);
    const rawEntry = (raw as { plugins: unknown[] }).plugins[index];

    if (input.mode === "public") {
      for (const found of privateReferences(rawEntry, `plugins[${index}]`)) report("private-url", found);
      if (entry.author.github !== PUBLIC_OWNER) report("author", `author.github is ${JSON.stringify(entry.author.github)}, not ${PUBLIC_OWNER}`);
      if (!("git" in entry.source) || !("range" in entry.source.git)) report("source", "a public entry installs from a git release range");
      else {
        const { subdir, tagPrefix } = entry.source.git;
        const expected = subdir === undefined ? undefined : `${basename(subdir)}/`;
        if (tagPrefix !== expected) report("tag-prefix", `tagPrefix ${JSON.stringify(tagPrefix)} is not ${JSON.stringify(expected)} (the directory's name, as the public crawler reads tags)`);
      }
    }

    // The icon: a file beside the catalog (public entries always), or a host icon name.
    if (typeof entry.icon === "string") {
      if (input.mode === "public") report("icon", `icon "${entry.icon}" is a host icon name; a public entry carries an icon file beside the catalog`);
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(entry.icon.url)) {
      if (!entry.icon.url.toLowerCase().startsWith("https:")) report("icon", `icon ${entry.icon.url} is not https, so BB can't fetch it`);
      else if (input.mode === "public") report("icon", `icon ${entry.icon.url} is remote; a public entry carries an icon file beside the catalog`);
    } else {
      // Relative to the catalog, read as BB reads it: the pathname of the URL (a query or fragment is not part of the file).
      const base = "https://marketplace.invalid/base/";
      const pathname = decodeURIComponent(new URL(entry.icon.url, base).pathname);
      const file = pathname.startsWith("/base/") ? inside(input.catalogDir, pathname.slice("/base/".length)) : { problem: "is outside its directory" };
      const problem = "problem" in file ? file.problem : imageProblem(file.path, ICON_USE);
      if (problem !== null) report("icon", `icon ${entry.icon.url} ${problem}`);
    }

    // Catalog screenshots: relative ones are files beside the catalog.
    // A v1 entry is strict and has no screenshots, so this reads undefined there.
    for (const shot of (entry as { screenshots?: readonly string[] }).screenshots ?? []) {
      if (/^https:/i.test(shot)) continue;
      const file = inside(input.catalogDir, shot);
      const problem = "problem" in file ? file.problem : imageProblem(file.path, SCREENSHOT_USE);
      if (problem !== null) report("screenshot", `screenshot ${shot} ${problem}`);
    }

    const dir = input.resolve(entry.source);
    if (dir === null || !existsSync(dir)) {
      report("unresolved", `this checkout has no package for its source${dir === null ? "" : ` (${relative(input.repoRoot, dir)})`}`);
      return;
    }
    if (input.mode === "public" && relative(input.repoRoot, dir).split(sep).includes("fixtures")) report("fixture", `${relative(input.repoRoot, dir)} is a test fixture`);
    checkPackage(entry, dir, input, report);
  });
  return findings;
}

function dedupe(findings: Finding[]): Finding[] {
  const keys = new Set<string>();
  return findings.filter((finding) => {
    const key = `${finding.entry} ${finding.code}`;
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
}
