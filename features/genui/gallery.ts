// genui.gallery: the example gallery's index and one component's examples,
// projected from one genui service read. Server only; the schemas are in
// gallery-model.ts.
//
// An example's state comes from everything it needs: its root, every
// component its slots use and the dependencies of all of them, transitively.
// Example-only children count for that example alone, never as the
// component's dependencies, so a callable Card can have an example that is
// preview only because its Text child is off.
//
// - Usable: every needed component is drawable with the actual active set,
//   and the agents' writer (agent/examples.ts) writes it with the lookup
//   `genui_examples` uses: callable, with a view in this version. The actual
//   set is judged as replies receive it, capped at ACTIVE_SET_MAX_BYTES:
//   past it every fence shows its source (`too_large`), so no example is
//   usable and each one carries that reason.
// - Preview only: drawable with the manager preview's hypothetical set
//   (manager-preview.ts: the component, its dependencies and what its
//   examples use turned on). The blockers are the needed components that
//   are not drawable now.
//
//   Turning more on never makes a component less callable: a component is
//   callable when it is available, on, in a library that is on, and its
//   dependencies are callable. Every needed component, and every dependency
//   of one, is in the preview's set. So "drawable in the preview" is
//   "drawable with everything on", and the index decides with one set with
//   everything on instead of one set per component. The examples answer
//   writes sources and draws with the component's own preview set.
//
// The index is projected once per stamp (createGalleryIndex) and sliced into
// pages, so following the pages does not re-project the catalog.
// - Cannot render: a needed component is not installed or cannot be drawn
//   even in the preview, or the writer refuses the example. Nothing is
//   written then, and the reason says why.
//
// An example that fails to be judged is Cannot render with what went wrong;
// it does not take the rest of the index with it.
import { canonicalDigest } from "../shared/preview-token";
import { ACTIVE_SET_MAX_BYTES, projectActiveSet, type AnswerSource } from "./active-answer";
import { writeExample, type CallableLookup } from "./agent/examples";
import type { ContractEntry } from "./catalog";
import { GENUI_ENGINE } from "./engine";
import { vocabularyOf } from "./fence/vocabulary";
import type { GalleryBlocker, GalleryCategory, GalleryComponent, GalleryExamplesAnswer, GalleryIndexAnswer, GalleryStamp, SourcedExample } from "./gallery-model";
import { sameStamp } from "./gallery-model";
import { originOf } from "./manager";
import { previewSource, sourceWith, usedByExamples } from "./manager-preview";
import { parseContractId, type Descriptor, type Example } from "./schema";
import type { Selection } from "./active-set";
import { selectionFromValues } from "./selection";
import type { GenuiView } from "./service";

export interface GalleryOptions {
  /** The built-in pack IDs, for each component's origin. */
  builtins: ReadonlySet<string>;
  /** Whether this version draws a native renderer; the engine's views by default, as for the agents. */
  hasView?: (rendererKey: string) => boolean;
}

const engineHasView = (rendererKey: string) => GENUI_ENGINE.nativeRenderers.has(rendererKey);

export const stampOf = (view: GenuiView): GalleryStamp => ({ epoch: view.appearance.epoch, revision: view.appearance.revision, catalog: view.catalog.revision });

// ---------------------------------------------------------------- metadata

/** The built-ins by name, whatever their major version. */
const BUILTIN_CATEGORIES: ReadonlyMap<string, GalleryCategory> = new Map([
  ["core/card", "layout"],
  ["core/stack", "layout"],
  ["core/text", "content"],
  ["core/table", "data"],
  ["interactive/metric", "data"],
  ["interactive/slider", "inputs"],
  ["interactive/button", "inputs"],
]);
/** Tags per category, the first category with a matching tag winning. */
const TAG_CATEGORIES: ReadonlyArray<readonly [GalleryCategory, readonly string[]]> = [
  ["layout", ["layout", "card", "stack"]],
  ["content", ["content", "text"]],
  ["data", ["data", "report", "table", "metric"]],
  ["inputs", ["input", "slider", "button"]],
];

/** Where the gallery files a component: a built-in by name, anything else by its tags (case-insensitive), else Other. */
export function categoryOf(descriptor: Pick<Descriptor, "id" | "tags">): GalleryCategory {
  const builtin = BUILTIN_CATEGORIES.get(descriptor.id.replace(/@\d+$/, ""));
  if (builtin !== undefined) return builtin;
  const tags = new Set((descriptor.tags ?? []).map((tag) => tag.toLowerCase()));
  return TAG_CATEGORIES.find(([, words]) => words.some((word) => tags.has(word)))?.[0] ?? "other";
}

/** Lower-case ASCII letters and digits joined by hyphens, at most 60 characters. */
function basenameOf(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
}

/** A suggested `.ui` file per example: from its title, else the component's name, unique within the component. */
export function suggestedFiles(descriptor: Pick<Descriptor, "id" | "examples">): string[] {
  const fallback = basenameOf(parseContractId(descriptor.id)?.name ?? descriptor.id) || "example";
  const taken = new Set<string>();
  return descriptor.examples.map(({ title }) => {
    const base = basenameOf(title) || fallback;
    let name = base;
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
    taken.add(name);
    return `${name}.ui`;
  });
}

const DIGEST_LENGTH = 16;

/** Each example's identity: its props' digest, and its key from the contract, title, props and occurrence. */
function identities(id: string, examples: readonly Example[]): Array<{ key: string; digest: string; occurrence: number }> {
  const seen = new Map<string, number>();
  return examples.map((example) => {
    const base = canonicalDigest({ title: example.title, props: example.props }).slice(0, DIGEST_LENGTH);
    const occurrence = (seen.get(base) ?? 0) + 1;
    seen.set(base, occurrence);
    return { key: `${id}#${base}#${occurrence}`, digest: canonicalDigest(example.props).slice(0, DIGEST_LENGTH), occurrence };
  });
}

// ---------------------------------------------------------------- states

/** What a selection can draw: the agents' callable lookup, and the stand-in note for what it cannot. */
interface Drawable {
  has(id: string): boolean;
  lookup: CallableLookup;
  note(id: string): string | undefined;
  /** Why nothing draws: the answer's `too_large` message, past `maxBytes`. */
  refused: string | null;
}

function drawableOf(source: AnswerSource, hasView: (rendererKey: string) => boolean, maxBytes: number): Drawable {
  const answer = projectActiveSet(source, [], maxBytes);
  const refused = answer.issues.find((issue) => issue.code === "too_large")?.message ?? null;
  const vocabulary = vocabularyOf(answer, hasView);
  const aliases = new Map([...answer.callable, ...answer.recipes, ...answer.unavailable].map((entry) => [entry.id, entry.alias]));
  const has = (id: string) => {
    const alias = aliases.get(id);
    return alias !== undefined && vocabulary.callable.has(alias);
  };
  return {
    has,
    refused,
    lookup: (id) => (has(id) ? { alias: aliases.get(id)!, props: source.catalog.contracts.get(id)!.descriptor.props } : undefined),
    note: (id) => {
      const alias = aliases.get(id);
      return alias === undefined ? undefined : vocabulary.unavailable.get(alias);
    },
  };
}

/** The components `example` of `id` needs, in the order it needs them, and the first one not installed. */
function needsOf(view: GenuiView, id: string, example: Example): { needed: string[]; missing: string | null } {
  const needed: string[] = [];
  const seen = new Set<string>();
  let missing: string | null = null;
  const need = (other: string) => {
    if (seen.has(other)) return;
    seen.add(other);
    const entry = view.catalog.contracts.get(other);
    if (entry === undefined) {
      missing ??= other;
      return;
    }
    needed.push(other);
    entry.descriptor.dependencies.forEach(need);
  };
  need(id);
  usedByExamples([example.props]).forEach(need);
  return { needed, missing };
}

/**
 * "Preview if enabled: Demo is off; DemoTextV1 is off." A component held
 * back by a dependency is named through its cause; one in a library that is
 * off and turned off itself is named for both.
 */
function previewReason(blockers: readonly GalleryBlocker[]): string {
  const parts: string[] = [];
  const add = (part: string) => parts.includes(part) || parts.push(part);
  for (const blocker of blockers) {
    if (blocker.status === "pack-off") add(`${blocker.library} is off`);
    if (blocker.switchedOff) add(`${blocker.alias} is off`);
  }
  return parts.length === 0 ? "Preview if enabled." : `Preview if enabled: ${parts.join("; ")}.`;
}

type Judged = Pick<SourcedExample, "state" | "blockers" | "reason" | "source">;

interface Readers {
  view: GenuiView;
  actual: Drawable;
  /** A drawable set with at least the preview's components on, made on first use. */
  hypothetical: () => Drawable;
  libraryName: (packId: string) => string;
  /** The person's choices, for a component's own switch. */
  selection: Selection;
}

function judge({ view, actual, hypothetical, libraryName, selection }: Readers, contract: ContractEntry, example: Example): Judged {
  if (actual.refused !== null) return { state: "cannot-render", blockers: [], reason: actual.refused, source: null };
  const { needed, missing } = needsOf(view, contract.id, example);
  if (missing !== null) return { state: "cannot-render", blockers: [], reason: `${missing} is not installed`, source: null };

  if (needed.every(actual.has)) {
    const written = writeExample(contract.descriptor, example, actual.lookup);
    if (written.ok) return { state: "usable", blockers: [], reason: null, source: written.source };
  }

  const preview = hypothetical();
  const undrawable = needed.find((id) => !preview.has(id));
  if (undrawable !== undefined) {
    const entry = view.catalog.contracts.get(undrawable)!;
    const reason = (!entry.available ? entry.unavailableReason : undefined) ?? preview.note(undrawable) ?? `${entry.alias} cannot be drawn`;
    return { state: "cannot-render", blockers: [], reason, source: null };
  }
  const written = writeExample(contract.descriptor, example, preview.lookup);
  if (!written.ok) return { state: "cannot-render", blockers: [], reason: written.reason, source: null };

  const blockers = needed
    .filter((id) => !actual.has(id))
    .map((id): GalleryBlocker => {
      const entry = view.active.entries.get(id)!;
      const switchedOff = !(selection.components[id] ?? view.catalog.contracts.get(id)!.descriptor.enabledByDefault);
      return { id, alias: entry.alias, status: entry.status, packId: entry.packId, library: libraryName(entry.packId), switchedOff };
    });
  return { state: "preview-only", blockers, reason: previewReason(blockers), source: written.source };
}

// ---------------------------------------------------------------- answers

interface Projected {
  row: Omit<GalleryComponent, "examples">;
  examples: SourcedExample[];
}

/** `contract`'s row and examples, judged against `actual` and, for what is not usable, `hypothetical`. */
function projectComponent(view: GenuiView, options: GalleryOptions, actual: Drawable, hypothetical: () => Drawable, contract: ContractEntry): Projected {
  const { catalog, active } = view;
  const entry = active.entries.get(contract.id)!;
  const libraryName = (packId: string) => catalog.packs.get(packId)?.name ?? packId;
  const { descriptor } = contract;
  const readers: Readers = { view, actual, hypothetical, libraryName, selection: selectionFromValues(view.appearance.values) };

  const ids = identities(contract.id, descriptor.examples);
  const files = suggestedFiles(descriptor);
  const examples = descriptor.examples.map((example, position): SourcedExample => {
    let judged: Judged;
    try {
      judged = judge(readers, contract, example);
    } catch (error) {
      judged = { state: "cannot-render", blockers: [], reason: `it could not be read: ${error instanceof Error ? error.message : String(error)}`, source: null };
    }
    return { ...ids[position]!, title: example.title, position, file: files[position]!, ...judged };
  });
  return {
    row: {
      id: contract.id,
      alias: entry.alias,
      packId: contract.packId,
      library: libraryName(contract.packId),
      origin: originOf(contract.packId, options.builtins),
      category: categoryOf(descriptor),
      tags: [...(descriptor.tags ?? [])],
      status: entry.status,
      reason: entry.reason ?? null,
      implementation: entry.implementation.implementationId,
      implementations: contract.implementations.filter((i) => i.available).map((i) => i.implementationId),
    },
    examples,
  };
}

/** `make`'s value, made on the first call. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

const withoutSource = ({ source: _source, ...example }: SourcedExample) => example;

/** The actual set, as replies receive it. */
const actualOf = (view: GenuiView, hasView: (rendererKey: string) => boolean) => drawableOf(view, hasView, ACTIVE_SET_MAX_BYTES);

/** The whole index at one stamp. */
interface Projection {
  stamp: GalleryStamp;
  totals: Extract<GalleryIndexAnswer, { ok: true }>["totals"];
  components: GalleryComponent[];
}

function projectGallery(view: GenuiView, options: GalleryOptions): Projection {
  const hasView = options.hasView ?? engineHasView;
  const actual = actualOf(view, hasView);
  // Uncapped: it only says what could draw, never what a reply receives.
  const everything = once(() => drawableOf(sourceWith(view, view.catalog, view.catalog.contracts.keys()), hasView, Number.POSITIVE_INFINITY));
  const all = [...view.active.entries.keys()].map((id) => projectComponent(view, options, actual, everything, view.catalog.contracts.get(id)!));
  const examples = all.flatMap((c) => c.examples);
  const count = (state: SourcedExample["state"]) => examples.filter((e) => e.state === state).length;
  return {
    stamp: stampOf(view),
    totals: { components: all.length, examples: examples.length, usable: count("usable"), previewOnly: count("preview-only"), cannotRender: count("cannot-render") },
    components: all.map((c) => ({ ...c.row, examples: c.examples.map(withoutSource) })),
  };
}

/**
 * The index reader: one page, `limit` components from `offset`, in the
 * manager's order, with totals over the whole catalog. Refused as stale when
 * `stamp` is not the view's. The last projection is kept for its stamp.
 */
export function createGalleryIndex(options: GalleryOptions) {
  let last: Projection | undefined;
  return (view: GenuiView, page: { offset: number; limit: number; stamp?: GalleryStamp }): GalleryIndexAnswer => {
    const stamp = stampOf(view);
    if (page.stamp !== undefined && !sameStamp(page.stamp, stamp)) return { ok: false, code: "stale", stamp };
    if (last === undefined || !sameStamp(last.stamp, stamp)) last = projectGallery(view, options);
    const end = page.offset + page.limit;
    return { ok: true, stamp, totals: last.totals, components: last.components.slice(page.offset, end), next: end < last.components.length ? end : null };
  };
}

/** One index page read on its own. */
export const galleryIndex = (view: GenuiView, options: GalleryOptions, page: { offset: number; limit: number; stamp?: GalleryStamp }): GalleryIndexAnswer =>
  createGalleryIndex(options)(view, page);

/** One component's examples with their sources, and the preview's active set a frame draws them against. */
export function galleryExamples(view: GenuiView, id: string, options: GalleryOptions, stamp?: GalleryStamp): GalleryExamplesAnswer {
  const current = stampOf(view);
  if (stamp !== undefined && !sameStamp(stamp, current)) return { ok: false, code: "stale", stamp: current };
  const contract = view.catalog.contracts.get(id);
  if (contract === undefined) return { ok: false, code: "unknown_component", stamp: current, message: `No component ${id} is installed.` };
  const hasView = options.hasView ?? engineHasView;
  const preview = once(() => previewSource(view, view.catalog, id, contract.descriptor.examples));
  const projected = projectComponent(view, options, actualOf(view, hasView), once(() => drawableOf(preview(), hasView, Number.POSITIVE_INFINITY)), contract);
  return {
    ok: true,
    stamp: current,
    component: projected.row,
    preview: { active: view.active.entries.get(id)?.callable === true, answer: projectActiveSet(preview(), []) },
    examples: projected.examples,
  };
}
