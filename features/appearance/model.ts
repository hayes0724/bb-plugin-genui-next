// What clients see of the appearance store: the change signal, a basis for
// checked writes and the read-only view. Browser-safe: no server imports.
import { z } from "zod";

/** Published after every committed appearance change, with `changeSignalSchema`'s payload. */
export const APPEARANCE_CHANGED_CHANNEL = "appearance:changed";

/**
 * Where an answer or signal sits in commit order. `seq` is only comparable
 * within one `epoch`; the epoch changes on every server start.
 */
export const changeSignalSchema = z.strictObject({ seq: z.number().int(), epoch: z.string() });
export type ChangeSignal = z.infer<typeof changeSignalSchema>;

/** What a checked write was based on: the revision the writer was showing, in its epoch. */
export const basisSchema = z.strictObject({ epoch: z.string().min(1), revision: z.number().int() });
export type BasisInput = z.infer<typeof basisSchema>;

/** A refused checked write: the paths that changed after the basis, with their current values. */
export const conflictSchema = z.strictObject({
  reason: z.enum(["leaf", "activation", "epoch"]),
  conflicts: z.array(z.strictObject({ path: z.string(), current: z.unknown() })),
});
export type Conflict = z.infer<typeof conflictSchema>;

const layerSchema = z.record(z.string(), z.unknown());

/** `appearance.get`: the full resolved view and its layers. */
export const appearanceSnapshotSchema = z.strictObject({
  epoch: z.string(),
  seq: z.number().int(),
  revision: z.number().int(),
  activationRev: z.number().int(),
  /** The component catalog revision this revision resolves against. */
  catalogRev: z.number().int(),
  activation: z
    .object({
      identity: z.string(),
      themeId: z.string().optional(),
      supplier: z.strictObject({ pluginId: z.string(), version: z.string(), fingerprint: z.string() }).optional(),
      digest: z.string().optional(),
      appliedAt: z.number().optional(),
      /** Per asset reference id: where it came from, its digest identity and what the publish did with it. */
      assets: z
        .record(z.string(), z.strictObject({ source: z.unknown(), identity: z.string(), outcome: z.string() }))
        .optional(),
      unsupported: z.array(z.string()).optional(),
      dropped: z.array(z.strictObject({ path: z.string(), message: z.string() })).optional(),
      /** A failed activation: the theme was selected but could not be read. */
      failure: z.strictObject({ reason: z.string(), path: z.string().optional(), message: z.string() }).optional(),
    })
    .nullable(),
  layers: z.strictObject({ base: layerSchema, preset: layerSchema.nullable(), edits: layerSchema }),
  values: z.record(z.string(), z.unknown()),
  sources: z.record(z.string(), z.enum(["edit", "preset", "base", "default", "fallback"])),
  issues: z.array(
    z.strictObject({
      path: z.string(),
      layer: z.enum(["edits", "preset", "base"]),
      kind: z.enum(["invalid", "missing"]),
      requested: z.unknown().optional(),
      message: z.string(),
    }),
  ),
});
export type AppearanceSnapshot = z.infer<typeof appearanceSnapshotSchema>;
