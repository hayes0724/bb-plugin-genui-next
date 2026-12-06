// BB's marketplace catalog rules (bb 0.51.0), restated so the validator
// refuses what `bb marketplace add` and `refresh` would refuse: the v1 and v2
// documents, their entries and sources, and the listing limits. Kept as data
// here; when BB changes them, this file changes and the live catalog check
// (bb marketplace add on a disposable instance) is the referee.
import semver from "semver";
import { z } from "zod";

export const MARKETPLACE_V1_SCHEMA_URL = "https://getbb.app/schemas/marketplace.schema.json";
export const MARKETPLACE_V2_SCHEMA_URL = "https://getbb.app/schemas/marketplace-v2.schema.json";

export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
export const TAG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/u;
export const HOST_ICON_PATTERN = /^[A-Za-z][A-Za-z0-9]*$/u;
const GIT_SUBDIR_PATTERN = /^(?![A-Za-z]:)(?!\/)(?!(?:[^/]+\/)*(?:\.|\.\.|\.git)(?:\/|$))[^/\\]+(?:\/[^/\\]+)*$/u;
const GIT_REF_PATTERN = /^(?!-)(?![\s\S]*\.\.)(?![\s\S]*@)(?![\s\S]*:)[\s\S]+$/u;
const GIT_TAG_PREFIX_PATTERN = /^(?!.*\.\.)(?!.*\/\/)(?!.*\/\.)(?![^/]*\.lock(?:\/|$))(?!.*\/[^/]*\.lock(?:\/|$))(?!.*\.$)[A-Za-z0-9][A-Za-z0-9._/-]*$/u;
const NPM_PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;
const SCREENSHOT_PATTERN =
  /^(?:[Hh][Tt][Tt][Pp][Ss]:\/\/[^\s]+\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp])|\.\/screenshots\/[a-z0-9][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp]))$/u;
const ICON_URL_PATTERN = /^(?!http:)(?:[Hh][Tt][Tt][Pp][Ss]:\/\/)?[^\s]+\.(?:[Ss][Vv][Gg]|[Pp][Nn][Gg]|[Ww][Ee][Bb][Pp])$/u;

export const CATEGORIES = [
  "themes-and-appearance",
  "thread-management",
  "thread-content",
  "memory-and-context",
  "security",
  "agents-and-providers",
  "environments",
  "token-usage-and-limits",
  "notifications",
  "code-and-reviews",
  "file-viewers-and-editors",
] as const;

export const LIMITS = {
  /** Catalog entry and package branding icons. */
  iconBytes: 256 * 1024,
  screenshots: 6,
  screenshotBytes: 2 * 1024 * 1024,
  screenshotMinWidth: 1200,
  secondaryCategories: 3,
  tags: 10,
  tagLength: 32,
} as const;

/** BB's derivePluginId: the package name without scope and "bb-plugin-", lowercased, other characters as "-". */
export function derivePluginId(packageName: string): string {
  const base = packageName.includes("/") ? (packageName.split("/").at(-1) ?? packageName) : packageName;
  return base
    .replace(/^bb-plugin-/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "");
}

const semverRange = z.string().min(1).refine((value) => semver.validRange(value) !== null, { message: "must be a valid semver range" });
const httpsUrl = z.string().min(1).refine(
  (value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  },
  { message: "must be an https URL" },
);
const icon = z.union([z.string().regex(HOST_ICON_PATTERN, "must be a host icon name"), z.object({ url: z.string().regex(ICON_URL_PATTERN, "must be an https URL or relative .svg, .png or .webp") }).strict()]);
const author = z.object({ name: z.string().min(1), github: z.string().regex(GITHUB_LOGIN_PATTERN).optional(), url: httpsUrl.optional() }).strict();
const npmSource = z
  .object({
    npm: z
      .object({
        package: z.string().regex(NPM_PACKAGE_PATTERN),
        range: semverRange.optional(),
        tag: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/u).optional(),
        registry: httpsUrl.optional(),
      })
      .strict()
      .refine((npm) => npm.range === undefined || npm.tag === undefined, { message: "range and tag are mutually exclusive" }),
  })
  .strict();
const subdir = z.string().regex(GIT_SUBDIR_PATTERN, "must be a relative directory inside the repository");
const gitSource = z.union([
  z.object({ git: z.object({ url: httpsUrl, subdir: subdir.optional(), ref: z.string().regex(GIT_REF_PATTERN) }).strict() }).strict(),
  z.object({ git: z.object({ url: httpsUrl, subdir: subdir.optional(), range: semverRange, tagPrefix: z.string().max(128).regex(GIT_TAG_PREFIX_PATTERN).optional() }).strict() }).strict(),
]);
const source = z.union([npmSource, gitSource]);
const tags = z.array(z.string().max(LIMITS.tagLength).regex(TAG_PATTERN)).max(LIMITS.tags);

const entryV1 = z.object({ id: z.string().regex(NAME_PATTERN), displayName: z.string().min(1), description: z.string().min(1), icon, tags: tags.optional(), author, source }).strict();
const entryV2 = z.object({
  id: z.string().regex(NAME_PATTERN),
  displayName: z.string().min(1),
  description: z.string().min(1),
  icon,
  category: z.enum(CATEGORIES).optional(),
  screenshots: z.array(z.string().min(1).regex(SCREENSHOT_PATTERN)).max(LIMITS.screenshots).optional(),
  overview: z.string().min(1).optional(),
  publishedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  tags: tags.optional(),
  author,
  source,
});

export const catalogSchema = z.union([
  z
    .object({
      $schema: z.literal(MARKETPLACE_V1_SCHEMA_URL).optional(),
      schemaVersion: z.literal(1),
      name: z.string().min(1).max(64).regex(NAME_PATTERN),
      displayName: z.string().min(1),
      description: z.string().min(1).optional(),
      plugins: z.array(entryV1),
    })
    .strict(),
  z.object({
    $schema: z.literal(MARKETPLACE_V2_SCHEMA_URL).optional(),
    schemaVersion: z.literal(2),
    name: z.string().regex(NAME_PATTERN),
    displayName: z.string().min(1),
    description: z.string().min(1).optional(),
    categories: z.array(z.unknown()).optional(),
    collections: z.array(z.unknown()).optional(),
    plugins: z.array(entryV2),
  }),
]);

export type Catalog = z.infer<typeof catalogSchema>;
export type Entry = Catalog["plugins"][number];
export type Source = Entry["source"];
export type GitSource = Extract<Source, { git: unknown }>["git"];

/** A package's bbMarketplace key, which BB reads strictly. */
export const packageMarketplaceSchema = z
  .object({
    category: z.enum(CATEGORIES).optional(),
    secondaryCategories: z.array(z.enum(CATEGORIES)).max(LIMITS.secondaryCategories).optional(),
    screenshots: z.array(z.string().min(1)).max(LIMITS.screenshots).optional(),
  })
  .strict();
