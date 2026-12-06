// The private development catalog for staging managed Git installs: the
// fixture themes (or the packages named) listed from a private repository at
// a ref, written to a directory outside this repository and never committed.
// The private URL comes from the caller. The catalog is written only when the
// validator, in staging mode, finds nothing.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { derivePluginId, MARKETPLACE_V2_SCHEMA_URL, type Catalog, type Entry } from "./rules";
import { normalizeGitUrl, validateCatalog, type Finding } from "./validate";

/** The S04 fixture themes, the default staging entries. */
export const FIXTURE_PACKAGES = ["themes/fixtures/theme-fixture-dawn", "themes/fixtures/theme-fixture-dusk"] as const;

export interface StagingOptions {
  repoRoot: string;
  /** Where marketplace.json and its icons go; must be outside the repository. */
  out: string;
  /** The private repository the managed installs clone (https). */
  gitUrl: string;
  /** The branch, tag or commit they check out. */
  ref: string;
  /** Repository-relative package directories; the fixture themes by default. */
  packages?: readonly string[];
  name?: string;
}

/** The real path of `path`, or of its nearest existing ancestor joined with the rest. */
function realish(path: string): string {
  const absolute = resolve(path);
  if (existsSync(absolute)) return realpathSync(absolute);
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(realish(parent), relative(parent, absolute));
}

const GIT_REF = /^(?!-)(?![\s\S]*\.\.)(?![\s\S]*@)(?![\s\S]*:)[^\s]+$/u;

export function writeStagingCatalog(options: StagingOptions): { catalog: Catalog; findings: Finding[] } {
  const root = realpathSync(options.repoRoot);
  const out = realish(options.out);
  const rel = relative(root, out);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(`The staging catalog goes outside the repository, not in ${options.out}.`);
  let url: URL | null = null;
  try {
    url = new URL(options.gitUrl);
  } catch {
    url = null;
  }
  if (url?.protocol !== "https:") throw new Error(`The staging source must be an https git URL (BB's catalog rule), not "${options.gitUrl}".`);
  if (!GIT_REF.test(options.ref)) throw new Error(`"${options.ref}" is not a git ref the catalog accepts.`);

  const icons: Array<{ from: string; to: string }> = [];
  const plugins: Entry[] = (options.packages ?? FIXTURE_PACKAGES).map((subdir) => {
    const manifest = JSON.parse(readFileSync(join(root, subdir, "package.json"), "utf8")) as {
      name: string;
      bb: { name: string; description: string; branding?: { icon?: string } };
      bbMarketplace?: { category?: string };
    };
    const id = derivePluginId(manifest.name);
    const branding = manifest.bb.branding?.icon ?? "Palette";
    let icon: Entry["icon"] = branding;
    if (branding.startsWith("./")) {
      icon = { url: `./icons/${id}.svg` };
      icons.push({ from: join(root, subdir, branding), to: join(out, "icons", `${id}.svg`) });
    }
    return {
      id,
      displayName: manifest.bb.name,
      description: manifest.bb.description,
      icon,
      category: (manifest.bbMarketplace?.category ?? "themes-and-appearance") as never,
      tags: ["staging"],
      author: { name: "GenUI Next staging" },
      source: { git: { url: options.gitUrl, subdir, ref: options.ref } },
    };
  });
  const catalog: Catalog = {
    $schema: MARKETPLACE_V2_SCHEMA_URL,
    schemaVersion: 2,
    name: options.name ?? "genui-staging",
    displayName: "GenUI Next (staging)",
    description: "Private development catalog for staging managed installs. Not for release.",
    plugins,
  } as Catalog;

  // Validate a draft beside the destination, then write it there.
  mkdirSync(out, { recursive: true });
  // A fresh directory of its own beside the destination; only it is removed.
  const draft = mkdtempSync(join(out, ".draft-"));
  mkdirSync(join(draft, "icons"), { recursive: true });
  for (const icon of icons) copyFileSync(icon.from, join(draft, relative(out, icon.to)));
  writeFileSync(join(draft, "marketplace.json"), `${JSON.stringify(catalog, null, 2)}\n`);
  const home = normalizeGitUrl(options.gitUrl);
  let findings: Finding[];
  try {
    findings = validateCatalog({
      catalogDir: draft,
      repoRoot: root,
      mode: "staging",
      resolve: (source) => ("git" in source && normalizeGitUrl(source.git.url) === home ? join(root, source.git.subdir ?? "") : null),
    });
  } finally {
    rmSync(draft, { recursive: true, force: true });
  }
  if (findings.length === 0) {
    mkdirSync(join(out, "icons"), { recursive: true });
    for (const icon of icons) copyFileSync(icon.from, icon.to);
    writeFileSync(join(out, "marketplace.json"), `${JSON.stringify(catalog, null, 2)}\n`);
  }
  return { catalog, findings };
}
