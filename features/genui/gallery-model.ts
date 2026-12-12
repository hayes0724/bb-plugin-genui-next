// genui.gallery: what the example gallery lists, and one component's
// examples with their sources. Browser-safe: the schemas and the freshness
// check are shared with the app; gallery.ts projects them on the server.
//
// - Every answer names the stamp it was read at: the appearance epoch and
//   revision and the catalog revision, the manager's own stamp. A selection,
//   binding, style, pack or definition change moves it.
// - Index pages carry the same stamp. A page asked for at an older stamp is
//   refused as `stale`, with the current stamp, and the reader restarts.
// - An example's state is the gallery's unit: `usable` (written and drawn
//   with the actual active set), `preview-only` (drawn only if its blockers
//   are turned on; `blockers` names every one) or `cannot-render` (`reason`
//   says why). Only an example that can be written has a source.
import { z } from "zod";
import { activeSetAnswerSchema } from "./active-answer";
import { blockerSchema, originSchema, statusSchema } from "./manager";

/** Components per index page; each has at most four examples. */
export const GALLERY_PAGE_MAX = 50;

export const galleryStampSchema = z.strictObject({ epoch: z.string(), revision: z.number().int(), catalog: z.number().int() });
export type GalleryStamp = z.infer<typeof galleryStampSchema>;

export const GALLERY_CATEGORIES = ["layout", "content", "data", "inputs", "other"] as const;
export type GalleryCategory = (typeof GALLERY_CATEGORIES)[number];

export const exampleStateSchema = z.enum(["usable", "preview-only", "cannot-render"]);
export type ExampleState = z.infer<typeof exampleStateSchema>;

/**
 * A component an example needs that is not callable now: the manager's
 * blocker, and whether its own switch is off (its choice, or its default).
 * The resolver's status names the first cause only, so a component in a
 * library that is off says `pack-off` even when it is turned off as well.
 */
export const galleryBlockerSchema = blockerSchema.extend({ switchedOff: z.boolean() });
export type GalleryBlocker = z.infer<typeof galleryBlockerSchema>;

const exampleFields = {
  /** `<contract id>#<digest of title and props>#<occurrence>`: stays with the example through a reorder or a rebind. */
  key: z.string(),
  /** The variant's name. */
  title: z.string(),
  /** Where the descriptor declares it, from 0. */
  position: z.number().int().min(0),
  /** The digest of its canonical props. */
  digest: z.string(),
  /** 1, or which copy it is of an earlier example with the same title and props. */
  occurrence: z.number().int().min(1),
  /** A suggested export name, unique within the component; never looked up. */
  file: z.string(),
  state: exampleStateSchema,
  /** For `preview-only`: every component it needs that is not callable now, in the order it needs them. */
  blockers: z.array(galleryBlockerSchema),
  /** Why it is not usable; null when it is. */
  reason: z.string().nullable(),
};
const indexExampleSchema = z.strictObject(exampleFields);
export type GalleryExample = z.infer<typeof indexExampleSchema>;

/** An example with its source: fence source for a usable or preview-only example, null when it cannot be written. */
const sourcedExampleSchema = z.strictObject({ ...exampleFields, source: z.string().nullable() });
export type SourcedExample = z.infer<typeof sourcedExampleSchema>;

const componentFields = {
  id: z.string(),
  alias: z.string(),
  packId: z.string(),
  /** The pack's name. */
  library: z.string(),
  origin: originSchema,
  category: z.enum(GALLERY_CATEGORIES),
  /** The descriptor's tags as declared. */
  tags: z.array(z.string()),
  /** The component's own state in the actual active set. */
  status: statusSchema,
  reason: z.string().nullable(),
  /** The implementation that serves it now. */
  implementation: z.string(),
  /** The implementations it could be bound to, the canonical one first. More than one offers a binding choice. */
  implementations: z.array(z.string()),
};
const indexComponentSchema = z.strictObject({ ...componentFields, examples: z.array(indexExampleSchema) });
export type GalleryComponent = z.infer<typeof indexComponentSchema>;

const totalsSchema = z.strictObject({
  components: z.number().int(),
  examples: z.number().int(),
  usable: z.number().int(),
  previewOnly: z.number().int(),
  cannotRender: z.number().int(),
});

const staleSchema = z.strictObject({ ok: z.literal(false), code: z.literal("stale"), stamp: galleryStampSchema });

export const galleryIndexInputSchema = z.union([
  z.strictObject({ limit: z.number().int().min(1).max(GALLERY_PAGE_MAX).optional() }),
  z.strictObject({ stamp: galleryStampSchema, offset: z.number().int().min(0), limit: z.number().int().min(1).max(GALLERY_PAGE_MAX).optional() }),
]);
export type GalleryIndexInput = z.infer<typeof galleryIndexInputSchema>;

export const galleryIndexAnswerSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    stamp: galleryStampSchema,
    /** Over the whole catalog, whichever page this is. */
    totals: totalsSchema,
    components: z.array(indexComponentSchema),
    /** The next page's offset, or null on the last page. */
    next: z.number().int().nullable(),
  }),
  staleSchema,
]);
export type GalleryIndexAnswer = z.infer<typeof galleryIndexAnswerSchema>;

export const galleryExamplesInputSchema = z.strictObject({ id: z.string().min(1).max(96), stamp: galleryStampSchema.optional() });
export type GalleryExamplesInput = z.infer<typeof galleryExamplesInputSchema>;

export const galleryExamplesAnswerSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    stamp: galleryStampSchema,
    component: z.strictObject(componentFields),
    /**
     * What a frame draws against: the manager preview's active set, with the
     * component, its dependencies and what its examples use turned on.
     * `active` says whether the component is callable now.
     */
    preview: z.strictObject({ active: z.boolean(), answer: activeSetAnswerSchema }),
    examples: z.array(sourcedExampleSchema),
  }),
  staleSchema,
  z.strictObject({ ok: z.literal(false), code: z.literal("unknown_component"), stamp: galleryStampSchema, message: z.string() }),
]);
export type GalleryExamplesAnswer = z.infer<typeof galleryExamplesAnswerSchema>;

export const sameStamp = (a: GalleryStamp, b: GalleryStamp): boolean => a.epoch === b.epoch && a.revision === b.revision && a.catalog === b.catalog;

/**
 * Whether an examples answer may be drawn for what the view shows now: the
 * same component at the same stamp. A late answer for an earlier target or
 * revision is dropped.
 */
export function isCurrentExamples(answer: GalleryExamplesAnswer, target: { id: string; stamp: GalleryStamp }): boolean {
  return answer.ok && answer.component.id === target.id && sameStamp(answer.stamp, target.stamp);
}
