// What each role resolves to: BB's stack, a set of library faces under one
// alias, or a system family; which face wins when several share a family,
// weight and style; and the alias per face set. Real SQLite with the shipped
// migrations.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { assetIdentity } from "../contract/digest";
import { MIGRATIONS } from "../migrations";
import { addFontBytes } from "./library";
import type { LibraryDeclaration } from "./model";
import { declarationsOf, faceSetAlias, resolveRoles } from "./resolve";
import type { ContentAddress } from "./store";
import { otf, ttf, woff, woff2 } from "./test-helpers";

const opened: Database.Database[] = [];
afterEach(() => opened.splice(0).forEach((db) => db.close()));

function database(): Database.Database {
  const db = new Database(":memory:");
  opened.push(db);
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

let ids = 0;
/** Adds a face; `at` is its created_at, `id` its id (default: the next in order). */
function add(
  db: Database.Database,
  face: { family: string; weight?: string | number; style?: string; bytes: Buffer; origin?: string | null; at?: number; id?: string },
) {
  ids += 1;
  const id = face.id ?? ids.toString(16).padStart(24, "0");
  addFontBytes(
    db,
    {
      family: face.family,
      weight: face.weight ?? 400,
      style: face.style ?? "normal",
      bytes: face.bytes,
      source: "url",
      sourceUrl: null,
      origin: face.origin ?? null,
    },
    { now: () => face.at ?? ids, newId: () => id },
  );
  return assetIdentity(face.bytes) as ContentAddress;
}

const roles = (values: Partial<Record<"sans" | "mono" | "terminal", string | null>>) => ({ sans: null, mono: null, terminal: null, ...values });

describe("declarationsOf", () => {
  const georgia: LibraryDeclaration = [{ family: "Georgia", system: true }];
  const menlo: LibraryDeclaration = [{ family: "Menlo", system: true }];
  const view = (values: Record<string, unknown>, preset: Record<string, unknown> | null) => ({ values, layers: { base: {}, preset, edits: {} } });

  it("takes the resolved declaration for the files, and the active theme's, its preset layer's, for the system families", () => {
    expect(declarationsOf(view({ "fonts.library": menlo }, { "fonts.library": georgia }))).toEqual({ declared: menlo, themed: georgia });
  });

  it("names no theme's declaration with no preset layer, as after a fold into a plain palette", () => {
    expect(declarationsOf(view({ "fonts.library": georgia }, null))).toEqual({ declared: georgia, themed: null });
    expect(declarationsOf(view({ "fonts.library": georgia }, {}))).toEqual({ declared: georgia, themed: null });
  });

  it("reads a declaration that fails its schema as none", () => {
    expect(declarationsOf(view({ "fonts.library": [{ family: "Georgia" }] }, { "fonts.library": "Georgia" }))).toEqual({ declared: null, themed: null });
  });
});

describe("resolveRoles", () => {
  it("answers bb for a role with no family", () => {
    expect(resolveRoles(database(), { roles: roles({}), declared: null, themed: null, pluginId: "genui-next" })).toEqual({
      sans: { kind: "bb" },
      mono: { kind: "bb" },
      terminal: { kind: "bb" },
    });
  });

  it("answers system for a family with no library face, declared when the active theme named it a system family", () => {
    const declared: LibraryDeclaration = [{ family: "Georgia", system: true }];
    expect(resolveRoles(database(), { roles: roles({ sans: "Georgia", mono: "Menlo" }), declared, themed: declared, pluginId: "genui-next" })).toMatchObject({
      sans: { kind: "system", family: "Georgia", declared: true },
      mono: { kind: "system", family: "Menlo", declared: false },
    });
  });

  it("answers a system family only the resolved declaration names, with no active theme naming it, as not declared", () => {
    // After a switch to a plain palette the fold keeps the theme's declaration in the base, and no theme is active.
    const declared: LibraryDeclaration = [{ family: "Georgia", system: true }];
    expect(resolveRoles(database(), { roles: roles({ sans: "Georgia" }), declared, themed: null, pluginId: "genui-next" }).sans).toEqual({
      kind: "system",
      family: "Georgia",
      declared: false,
    });
  });

  it("answers the library faces of a family under one alias, matching the family as CSS does, without case", () => {
    const db = database();
    const content = add(db, { family: "JetBrains Mono", weight: "100 800", bytes: woff2(900, 1) });
    const resolved = resolveRoles(db, { roles: roles({ mono: "jetbrains mono" }), declared: null, themed: null, pluginId: "genui-next" });
    expect(resolved.mono).toEqual({
      kind: "library",
      family: "jetbrains mono",
      alias: faceSetAlias([{ content, weight: "100 800", style: "normal" }]),
      faces: [{ content, url: `/api/v1/plugins/genui-next/http/fonts/file?content=${content}`, weight: "100 800", style: "normal", format: "woff2" }],
    });
  });

  it("declares a static family of three files as one set under one alias, so each weight and style finds its file", () => {
    const db = database();
    const regular = add(db, { family: "Inter", weight: 400, bytes: ttf(600, 1) });
    const bold = add(db, { family: "Inter", weight: 700, bytes: ttf(600, 2) });
    const italic = add(db, { family: "Inter", weight: 400, style: "italic", bytes: ttf(600, 3) });
    const resolved = resolveRoles(db, { roles: roles({ sans: "Inter" }), declared: null, themed: null, pluginId: "genui-next" }).sans;
    if (resolved.kind !== "library") throw new Error(resolved.kind);
    expect(resolved.faces.map((face) => [face.weight, face.style, face.content])).toEqual([
      ["400", "normal", regular],
      ["400", "italic", italic],
      ["700", "normal", bold],
    ]);
    // The alias names the whole set, not its first face.
    expect(resolved.alias).toBe(faceSetAlias(resolved.faces));
    expect(resolved.alias).not.toBe(faceSetAlias(resolved.faces.slice(0, 1)));
  });

  it("declares weight ranges before static weights, so an exact static face wins where they overlap", () => {
    const db = database();
    // A static 100 would sort before the range by weight alone.
    const variable = add(db, { family: "Mono", weight: "100 900", bytes: woff2(500, 1) });
    const thin = add(db, { family: "Mono", weight: 100, bytes: woff2(500, 2) });
    const resolved = resolveRoles(db, { roles: roles({ mono: "Mono" }), declared: null, themed: null, pluginId: "genui-next" }).mono;
    if (resolved.kind !== "library") throw new Error(resolved.kind);
    expect(resolved.faces.map((face) => face.content)).toEqual([variable, thin]);
  });

  it("gives two roles naming one family the same alias", () => {
    const db = database();
    add(db, { family: "Fira Code", bytes: woff(500, 1) });
    const resolved = resolveRoles(db, { roles: roles({ mono: "Fira Code", terminal: "Fira Code" }), declared: null, themed: null, pluginId: "genui-next" });
    expect(resolved.mono).toEqual(resolved.terminal);
  });

  describe("which face wins for one family, weight and style", () => {
    const winner = (db: Database.Database, declared: LibraryDeclaration | null) => {
      const resolved = resolveRoles(db, { roles: roles({ sans: "Inter" }), declared, themed: null, pluginId: "genui-next" }).sans;
      if (resolved.kind !== "library") throw new Error(resolved.kind);
      expect(resolved.faces).toHaveLength(1);
      return resolved.faces[0]!.content;
    };

    it("1. the file the active revision declares for that family", () => {
      const db = database();
      add(db, { family: "Inter", bytes: otf(400, 1), at: 1 });
      add(db, { family: "Inter", bytes: otf(400, 2), origin: "theme-a", at: 2 });
      const declared = add(db, { family: "Inter", bytes: otf(400, 3), origin: "theme-b", at: 3 });
      expect(winner(db, [{ family: "Inter", files: [{ weight: "400", style: "normal", content: declared }] }])).toBe(declared);
    });

    it("not a file the declaration names for another family", () => {
      const db = database();
      const mine = add(db, { family: "Inter", bytes: otf(400, 1), at: 2 });
      const other = add(db, { family: "Inter", bytes: otf(400, 2), origin: "theme-a", at: 1 });
      expect(winner(db, [{ family: "Inter Display", files: [{ weight: "400", style: "normal", content: other }] }])).toBe(mine);
    });

    it("2. then the person's own face, even when newer", () => {
      const db = database();
      add(db, { family: "Inter", bytes: otf(400, 1), origin: "theme-a", at: 1 });
      const mine = add(db, { family: "Inter", bytes: otf(400, 2), at: 5 });
      expect(winner(db, null)).toBe(mine);
    });

    it("3. then the oldest", () => {
      const db = database();
      add(db, { family: "Inter", bytes: otf(400, 1), origin: "theme-b", at: 7 });
      const oldest = add(db, { family: "Inter", bytes: otf(400, 2), origin: "theme-a", at: 3 });
      expect(winner(db, null)).toBe(oldest);
    });

    it("ties at the same time break by face id", () => {
      const db = database();
      add(db, { family: "Inter", bytes: otf(400, 1), origin: "theme-a", at: 3, id: "b".repeat(24) });
      const first = add(db, { family: "Inter", bytes: otf(400, 2), origin: "theme-b", at: 3, id: "a".repeat(24) });
      expect(winner(db, null)).toBe(first);
    });
  });
});

describe("faceSetAlias", () => {
  const a = { content: `sha256:${"a".repeat(64)}` as ContentAddress, weight: "400", style: "normal" as const };
  const b = { content: `sha256:${"b".repeat(64)}` as ContentAddress, weight: "700", style: "normal" as const };

  it("depends on the set, not its order, and never on a family name", () => {
    expect(faceSetAlias([a, b])).toBe(faceSetAlias([b, a]));
    expect(faceSetAlias([a, b])).not.toBe(faceSetAlias([a]));
    expect(faceSetAlias([a])).not.toBe(faceSetAlias([{ ...a, weight: "700" }]));
    expect(faceSetAlias([a])).toMatch(/^gnx-font-[0-9a-f]{16}$/);
  });
});
