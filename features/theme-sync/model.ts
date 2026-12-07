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

/**
 * What woke a run: BB's palette selection event or its plugin change event,
 * the poll tick, the backoff timer, a request (`theme retry`, Reset to theme),
 * the first run of a start, a realtime reconnection, or a second look after a
 * run found the selection had moved. `theme inherit` is an edit and starts no
 * run.
 */
export const RUN_CAUSES = [
  "event:system:config-changed",
  "event:system:changed",
  "poll",
  "retry",
  "request:retry",
  "request:reapply",
  "startup",
  "reconnect",
  "superseded",
] as const;
export type RunCause = (typeof RUN_CAUSES)[number];

/** The run the service last started. `followUp`: it ran after another run for the same palette, for the cause that asked. */
export const lastRunSchema = z.strictObject({
  cause: z.enum(RUN_CAUSES),
  followUp: z.boolean(),
  identity: z.string(),
  at: z.number(),
});
export type LastRun = z.infer<typeof lastRunSchema>;

/** Asset outcomes that leave the asset in use; any other outcome is a problem Retry reads again. */
export const PRESENT_OUTCOMES: ReadonlySet<string> = new Set(["promoted", "reused"]);

/**
 * `theme status --filter`: `overrides`, the settings whose value is the
 * person's own (an edit, or a base entry); `problems`, the settings with an
 * issue or a fallback and the assets not in use, beside the theme's own
 * failure, unsupported and dropped paths.
 */
export const STATUS_FILTERS = ["overrides", "problems"] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];
export const themeStatusInputSchema = z.union([z.null(), z.strictObject({ filter: z.enum(STATUS_FILTERS) })]);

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
    /** What woke the last run this start made; null until its first run. */
    lastRun: lastRunSchema.nullable(),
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
/** Omitted (or null), Retry reads again every failed step; with a path, only that setting's or asset's failed assets. */
export const themeRetryInputSchema = z.union([z.null(), z.strictObject({ path: z.string().min(1) })]);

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

const previewSideSchema = z.strictObject({ value: z.unknown().optional(), source: z.enum(["edit", "preset", "base", "default", "fallback"]).optional() });

/** `theme.preview`: what choosing a BB palette would do, without choosing it (preview.ts). */
export const themePreviewInputSchema = z.strictObject({ themeId: z.string().min(1).max(512) });
export const themePreviewSchema = z.strictObject({
  themeId: z.string(),
  identity: z.string(),
  kind: z.enum(["builtin", "file", "plugin"]),
  outcome: z.enum(["preset", "plain", "unavailable", "waiting_supplier"]),
  reason: z.string().optional(),
  path: z.string().optional(),
  message: z.string(),
  supplier: z.strictObject({ pluginId: z.string(), version: z.string(), status: z.string() }).nullable(),
  retiresEdits: z.boolean(),
  assets: z.record(z.string(), z.unknown()),
  unsupported: z.array(z.string()),
  changes: z.array(z.strictObject({ path: z.string(), now: previewSideSchema, after: previewSideSchema })),
  revision: z.number().int(),
  epoch: z.string(),
});
