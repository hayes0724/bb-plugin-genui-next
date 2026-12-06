// What clients and the CLI see of theme sync: `theme.status` and the answers
// of `theme.inherit`, `theme.retry` and `theme.reapply`. Browser-safe.
import { z } from "zod";
import { basisSchema, conflictSchema } from "../appearance/model";

export const THEME_PHASES = ["applied", "failed", "plain", "switching", "running", "waiting_retry", "holding", "waiting_supplier"] as const;

const leafSchema = z.strictObject({
  value: z.unknown().optional(),
  source: z.enum(["edit", "preset", "base", "default", "fallback"]).optional(),
  base: z.unknown().optional(),
  preset: z.unknown().optional(),
  edit: z.unknown().optional(),
  requested: z.unknown().optional(),
  issue: z.string().optional(),
  /** A personal choice the plain fold kept from this theme's suggestion. */
  keptFrom: z.string().optional(),
});

export const themeStatusSchema = z.strictObject({
  /** The identity the head's claim names: `<pluginId>:<themeId>` or `plain:<themeId>`. */
  identity: z.string().nullable(),
  themeId: z.string().nullable(),
  kind: z.enum(["builtin", "file", "plugin"]).nullable(),
  supplier: z.strictObject({ pluginId: z.string(), version: z.string(), status: z.string().nullable() }).nullable(),
  phase: z.enum(THEME_PHASES),
  reason: z.string().optional(),
  path: z.string().optional(),
  message: z.string().optional(),
  appliedAt: z.number().optional(),
  digest: z.string().optional(),
  assets: z.record(z.string(), z.strictObject({ outcome: z.string(), requested: z.unknown().optional() })),
  unsupported: z.array(z.string()),
  dropped: z.array(z.strictObject({ path: z.string(), message: z.string() })),
  retry: z.strictObject({ at: z.number(), attempt: z.number().int() }).nullable(),
  leaves: z.record(z.string(), leafSchema),
  /** From the running service's memory, not the database: empty right after a start until its first run. */
  memory: z.strictObject({
    phase: z.string(),
    observedThemeId: z.string().nullable(),
    hold: z.strictObject({ supplierId: z.string(), since: z.number(), confirming: z.boolean() }).nullable(),
  }),
  revision: z.number().int(),
  /** The revision whose activation last retired the edits: a switch, a return to a palette, or a Reset to theme. */
  activationRev: z.number().int(),
  seq: z.number().int(),
  epoch: z.string(),
});
export type ThemeStatus = z.infer<typeof themeStatusSchema>;

export const RUN_OUTCOMES = ["published", "unchanged", "failed", "superseded", "waiting_supplier", "holding", "not_running", "timeout", "conflict"] as const;

export const themeRunReplySchema = z.strictObject({
  outcome: z.enum(RUN_OUTCOMES),
  reason: z.string().optional(),
  message: z.string().optional(),
  /** With outcome `conflict`: what changed since the reviewed basis, as `theme.inherit` reports it. */
  conflict: conflictSchema.optional(),
  status: themeStatusSchema,
});
export type ThemeRunReply = z.infer<typeof themeRunReplySchema>;

/** What Reset to theme's confirmation showed: the status's epoch, revision, palette (`identity`) and `activationRev`. */
export const reviewedThemeSchema = basisSchema.extend({ identity: z.string().min(1), activationRev: z.number().int() });
export type ReviewedThemeInput = z.infer<typeof reviewedThemeSchema>;

/** Omitted (or null), Reset to theme is blind, as the CLI's is. */
export const themeReapplyInputSchema = z.union([z.null(), z.strictObject({ expected: reviewedThemeSchema })]);

export const themeInheritInputSchema = z.strictObject({
  paths: z.array(z.string()).min(1),
  /** A checked write; omitted, the write is blind. */
  expected: basisSchema.optional(),
});

export const themeInheritReplySchema = z.strictObject({
  changed: z.boolean(),
  conflict: conflictSchema.optional(),
  status: themeStatusSchema,
});
export type ThemeInheritReply = z.infer<typeof themeInheritReplySchema>;
