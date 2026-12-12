// What each font role resolves to, read against the library in the caller's
// transaction (design §3). Server only.
//
// A role naming no family is BB's own stack. A family with faces in the
// library is a face set declared under one alias; one without is a system
// family, which the device has or not. Family names match as CSS matches
// them: without ASCII case.
//
// Several faces may share a family, weight and style: the person's own and a
// theme's, or two themes'. For each weight and style one face is used, the
// first of:
//
// 1. a file the active revision's declaration names for that family;
// 2. the person's own faces (`origin` null);
// 3. the rest, oldest first;
//
// with ties broken by face id, so the choice never depends on row order.
//
// A system family is `declared` only while the theme that names it is active:
// its preset layer's declaration. A fold into a plain palette keeps the
// theme's declaration in the base, and with no theme active nothing claims the
// family is the theme's.
//
// The alias is per face set, not per file: a static family's Regular, Bold
// and Italic are three files, and one alias per file would make the browser
// draw every weight from the first. It is derived from the set's content and
// faces only, so a theme's file declared as "Arial" never shadows Arial, and
// two themes' different files for one family never share an alias.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalJson } from "../contract/digest";
import type { FontFormat, FontStyle } from "./format";
import type { AppearanceView } from "../appearance/store";
import { FONT_ROLES, LIBRARY_PATH, fontFileUrl, libraryDeclarationSchema, type FontRole, type LibraryDeclaration, type RoleFace, type RoleResolution } from "./model";

/** One face of a set, as the alias is derived from it. */
export interface AliasFace {
  content: string;
  weight: string;
  style: FontStyle;
}

/** `gnx-font-` and 16 hex of the SHA-256 of the set's sorted faces. */
export function faceSetAlias(faces: readonly AliasFace[]): string {
  const key = (face: AliasFace) => `${face.content}\u0000${face.weight}\u0000${face.style}`;
  const sorted = [...faces].sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0)).map((face) => [face.content, face.weight, face.style]);
  return `gnx-font-${createHash("sha256").update(canonicalJson(sorted)).digest("hex").slice(0, 16)}`;
}

interface Candidate {
  id: string;
  content: string;
  weight: string;
  style: FontStyle;
  format: FontFormat;
  origin: string | null;
  createdAt: number;
}

const lower = (text: string) => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

/** The contents the declaration names for `family`, without ASCII case. */
function declaredContents(declared: LibraryDeclaration | null, family: string): Set<string> {
  const contents = new Set<string>();
  for (const entry of declared ?? []) {
    if (!("files" in entry) || lower(entry.family) !== lower(family)) continue;
    for (const file of entry.files) if (typeof file.content === "string") contents.add(file.content);
  }
  return contents;
}

const isRange = (weight: string) => weight.includes(" ");
const lowWeight = (weight: string) => Number(weight.split(" ")[0]);

/** Ranges first, so an exact static face declared after one wins where they overlap; then by weight and style. */
function declarationOrder(x: RoleFace, y: RoleFace): number {
  return (
    Number(isRange(y.weight)) - Number(isRange(x.weight)) ||
    lowWeight(x.weight) - lowWeight(y.weight) ||
    x.weight.localeCompare(y.weight) ||
    (x.style === y.style ? 0 : x.style === "normal" ? -1 : 1) ||
    (x.content < y.content ? -1 : x.content > y.content ? 1 : 0)
  );
}

/** A view's two declarations: the resolved one, whose files a role prefers, and the active theme's, which names its system families. */
export function declarationsOf(view: Pick<AppearanceView, "values" | "layers">): { declared: LibraryDeclaration | null; themed: LibraryDeclaration | null } {
  const parse = (value: unknown) => {
    const parsed = libraryDeclarationSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
  return { declared: parse(view.values[LIBRARY_PATH]), themed: parse(view.layers.preset?.[LIBRARY_PATH] ?? null) };
}

interface Declarations {
  declared: LibraryDeclaration | null;
  themed: LibraryDeclaration | null;
}

function resolveFamily(db: Database.Database, family: string, { declared, themed }: Declarations, pluginId: string): RoleResolution {
  const candidates = db
    .prepare(
      `SELECT f.id, f.content_hash AS content, f.weight, f.style, file.format, f.origin, f.created_at AS createdAt
       FROM fonts_face f JOIN fonts_file file USING (content_hash)
       WHERE lower(f.family) = lower(?)`,
    )
    .all(family) as Candidate[];
  if (candidates.length === 0) {
    const named = (themed ?? []).some((entry) => "system" in entry && lower(entry.family) === lower(family));
    return { kind: "system", family, declared: named };
  }
  const preferred = declaredContents(declared, family);
  const rank = (face: Candidate) => (preferred.has(face.content) ? 0 : face.origin === null ? 1 : 2);
  const compare = (x: Candidate, y: Candidate) =>
    rank(x) - rank(y) || x.createdAt - y.createdAt || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  const chosen = new Map<string, Candidate>();
  for (const face of candidates) {
    const key = `${face.weight}\u0000${face.style}`;
    const held = chosen.get(key);
    if (held === undefined || compare(face, held) < 0) chosen.set(key, face);
  }
  const faces = [...chosen.values()]
    .map(
      (face): RoleFace => ({
        content: face.content as RoleFace["content"],
        url: fontFileUrl(pluginId, face.content),
        weight: face.weight,
        style: face.style,
        format: face.format,
      }),
    )
    .sort(declarationOrder);
  return { kind: "library", family, alias: faceSetAlias(faces), faces };
}

/** Each role's resolution. Call inside the read or write transaction whose view gave `roles` and the declarations (declarationsOf). */
export function resolveRoles(
  db: Database.Database,
  input: { roles: Readonly<Record<FontRole, string | null>>; pluginId: string } & Declarations,
): Record<FontRole, RoleResolution> {
  const byFamily = new Map<string, RoleResolution>();
  const resolve = (family: string | null): RoleResolution => {
    if (family === null) return { kind: "bb" };
    const known = byFamily.get(family);
    if (known !== undefined) return known;
    const resolution = resolveFamily(db, family, input, input.pluginId);
    byFamily.set(family, resolution);
    return resolution;
  };
  return Object.fromEntries(FONT_ROLES.map((role) => [role, resolve(input.roles[role])])) as Record<FontRole, RoleResolution>;
}
