// Fonts feature, shared by the server and the app bundle: no Node or SDK
// runtime imports.
//
// The settings are one switch for the overlay (`enabled`) and one family per
// role. A role names a family, or null for BB's own stack. It is not checked
// against the library on write: a family may be a system font, or its faces
// may arrive later. What a role resolves to (library faces, a system family or
// BB's stack) is the server's answer in the snapshot (resolve.ts).
import { z } from "zod";
import { basisSchema, conflictSchema } from "../appearance/model";
import { contentAddressSchema, failureMarkerSchema } from "../background/content";
import { booleanLeaf, defineSettings, familyLeaf, type SettingsValues } from "../contract/descriptor";
import { FAMILY_JSON, FONT_FORMATS, FONT_STYLES, canonicalWeight, familySchema } from "./format";

/** Realtime channel the server publishes after every committed fonts change, the library's included. */
export const FONTS_CHANGED_CHANNEL = "fonts:changed";

export const FONT_ROLES = ["sans", "mono", "terminal"] as const;
export type FontRole = (typeof FONT_ROLES)[number];

/** The BB token each role sets. */
export const ROLE_TOKENS: Readonly<Record<FontRole, string>> = {
  sans: "--font-sans",
  mono: "--font-mono",
  terminal: "--font-terminal",
};

const name = { schema: familySchema, json: FAMILY_JSON };

export const fontsSettings = defineSettings({
  owner: "fonts",
  title: "Fonts",
  editor: "fonts",
  setCommand: (key, value) => ["fonts", "set", key, value],
  leaves: {
    enabled: booleanLeaf({
      label: "Use these fonts",
      hint: "Turns the three fonts below on or off at once. Off, BB's own fonts show.",
      surface: "font overlay",
      default: true,
    }),
    sans: familyLeaf({
      label: "Interface font",
      hint: "BB's interface and prose. Empty uses BB's default.",
      surface: "BB UI stack (--font-sans)",
      default: null,
      name,
    }),
    mono: familyLeaf({
      label: "Code font",
      hint: "Code blocks and inline code. Empty uses BB's default.",
      surface: "code stack (--font-mono)",
      default: null,
      name,
    }),
    terminal: familyLeaf({
      label: "Terminal font",
      hint: "The terminal. Empty uses BB's default.",
      surface: "terminal stack (--font-terminal)",
      default: null,
      name,
    }),
  },
});

export type FontsSettings = SettingsValues<typeof fontsSettings>;
export const DEFAULT_FONTS_SETTINGS: FontsSettings = fontsSettings.defaults;

// ---- The preset's declaration (`fonts.library`) ---------------------------------

/** The appearance path a theme's top-level `fonts` is written to. */
export const LIBRARY_PATH = "fonts.library";

const canonicalWeightSchema = z.string().refine((weight) => canonicalWeight(weight) === weight, { message: "Not a canonical weight." });

/** One declared file: its face, and its content address, or why its import failed. */
const declaredFileSchema = z.strictObject({
  weight: canonicalWeightSchema,
  style: z.enum(FONT_STYLES),
  content: z.union([contentAddressSchema, failureMarkerSchema]),
});

/**
 * What a theme declared, as the preset layer holds it, and as a fold into a
 * plain palette keeps it in the base: system families, and families of files
 * by content. Null declares nothing.
 */
export const libraryDeclarationSchema = z
  .array(
    z.union([
      z.strictObject({ family: familySchema, system: z.literal(true) }),
      z.strictObject({ family: familySchema, files: z.array(declaredFileSchema).min(1) }),
    ]),
  )
  .nullable();
export type LibraryDeclaration = NonNullable<z.infer<typeof libraryDeclarationSchema>>;

// ---- The snapshot ------------------------------------------------------------

/** One face of a role's set, as the overlay declares it. */
export const roleFaceSchema = z.object({
  content: contentAddressSchema,
  /** The font file route for this content. */
  url: z.string(),
  weight: z.string(),
  style: z.enum(FONT_STYLES),
  format: z.enum(FONT_FORMATS),
});
export type RoleFace = z.infer<typeof roleFaceSchema>;

/**
 * What a role resolves to on the server:
 *
 * - `bb`: no family; BB's own stack.
 * - `library`: faces in the library, declared under `alias` (one per face set).
 * - `system`: no library face; the device decides. `declared` when the active
 *   theme named it as a system family.
 */
export const roleResolutionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("bb") }),
  z.object({ kind: z.literal("library"), family: z.string(), alias: z.string(), faces: z.array(roleFaceSchema).min(1) }),
  z.object({ kind: z.literal("system"), family: z.string(), declared: z.boolean() }),
]);
export type RoleResolution = z.infer<typeof roleResolutionSchema>;

export const libraryFaceSchema = z.object({
  id: z.string(),
  family: z.string(),
  weight: z.string(),
  style: z.enum(FONT_STYLES),
  format: z.enum(FONT_FORMATS),
  size: z.number().int(),
  content: contentAddressSchema,
  /** Null for the person's own faces; a theme's activation identity otherwise. */
  origin: z.string().nullable(),
  sourceUrl: z.string().nullable(),
  createdAt: z.number(),
});
export type LibraryFace = z.infer<typeof libraryFaceSchema>;

const sourceSchema = z.enum(["edit", "preset", "base", "default", "fallback"]);

/** Every fonts RPC answers with this, and where it sits in commit order. */
export const fontsSnapshotSchema = z.object({
  settings: fontsSettings.schema,
  /** Where each setting's value came from. */
  sources: z.record(z.string(), sourceSchema),
  roles: z.object({ sans: roleResolutionSchema, mono: roleResolutionSchema, terminal: roleResolutionSchema }),
  library: z.array(libraryFaceSchema),
  revision: z.number().int(),
  seq: z.number().int(),
  epoch: z.string(),
  /** The revision where the active theme last changed: a write checked against an older one is refused. */
  activationRev: z.number().int(),
});
export type FontsSnapshot = z.infer<typeof fontsSnapshotSchema>;

/** `fonts.updateSettings`: a patch, checked against `expected` when the caller sends one. */
export const fontsUpdateInputSchema = fontsSettings.patchSchema.extend({ expected: basisSchema.optional() });
export type FontsUpdateInput = z.infer<typeof fontsUpdateInputSchema>;

/** The snapshot after the write, or the current one with the conflict that refused it. */
export const fontsUpdateReplySchema = fontsSnapshotSchema.extend({ conflict: conflictSchema.optional() });
export type FontsUpdateReply = z.infer<typeof fontsUpdateReplySchema>;

/** The font file route's URL for one content address. */
export function fontFileUrl(pluginId: string, content: string): string {
  return `/api/v1/plugins/${pluginId}/http/fonts/file?content=${content}`;
}
