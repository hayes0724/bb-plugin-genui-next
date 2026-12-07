// `bb genui-next genui library …`, `genui component …` and `genui style …`:
// reading the active set, showing one library or component as the manager
// does, turning libraries on and off, swapping one for another, binding a
// component to an implementation, saving or removing a local definition, and
// setting the style. Reads project the manager's own answers (manager.ts,
// manager-model.ts, manager-preview.ts), and every write goes through the same
// service and planners as the manager. Server only.
//
// A write reads the head, plans the change from it, previews it through the
// service and commits exactly what it previewed, in one call. A race inside
// the call is a conflict: nothing is retried.
//
// `--preview` stops after the preview and prints a token. `--expect TOKEN`
// commits only against that token's basis (the appearance epoch and revision,
// or the pack revisions) and only if the change's effect at the head still
// has the token's digest. A token names one preview and grants nothing: the
// service re-checks the basis and the effect inside the write's transaction
// either way.
//
// Refusals are PluginCliErrors with a stable code: exit 1. Usage errors these
// commands find themselves exit USAGE_EXIT.
import { createHash } from "node:crypto";
import { PluginCliError, cliCommand, type PluginCliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Basis } from "../appearance/store";
import type { CatalogSnapshot } from "./catalog";
import { readPackFiles } from "./cli";
import { CUSTOM_PACK_ID } from "./custom";
import { BUILTIN_PACKS } from "./engine";
import { projectDetails, projectManager, styleCell, type DetailsAnswer } from "./manager";
import { matches, ORIGIN_LABELS, statusText, TYPE_LABELS, type Filters } from "./manager-model";
import { projectPreview } from "./manager-preview";
import { BINDINGS_PREFIX, bindingPath, componentPath, componentStylePath, DEFAULT_LIBRARIES, LIBRARIES_PATH, stylePath } from "./paths";
import { STYLE_DEFAULTS, STYLE_LEAF_NAMES, STYLE_LEAVES, type StyleLeaf } from "./schema";
import type {
  CatalogOutcome,
  CatalogPreview,
  GenuiService,
  GenuiView,
  SelectionOutcome,
  SelectionPreview,
} from "./service";

/** The exit code for a usage error these commands raise themselves. */
export const USAGE_EXIT = 2;
/** The longest token the runner's CLI form admits. */
export const MAX_TOKEN_LENGTH = 1024;

// ---------------------------------------------------------------- refusals

const refuse = (code: string, message: string, hint?: string): never => {
  throw new PluginCliError(message, { code, exitCode: 1, ...(hint === undefined ? {} : { hint }) });
};
const usage = (message: string, hint?: string): never => {
  throw new PluginCliError(message, { code: "usage", exitCode: USAGE_EXIT, ...(hint === undefined ? {} : { hint }) });
};

// ---------------------------------------------------------------- tokens

const revisionSchema = z.number().int().min(1).nullable();
const tokenSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("selection"),
    basis: z.strictObject({ epoch: z.string().min(1).max(128), revision: z.number().int().min(0) }),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    v: z.literal(1),
    kind: z.literal("catalog"),
    basis: z.strictObject({ packs: z.record(z.string().max(96), revisionSchema) }),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);
export type Token = z.infer<typeof tokenSchema>;

export const encodeToken = (token: Token): string => Buffer.from(JSON.stringify(token)).toString("base64url");

/** The token `--expect` names, for a write of `kind`; a malformed or foreign one is a usage error. */
export function decodeToken<K extends Token["kind"]>(text: string, kind: K): Extract<Token, { kind: K }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    parsed = undefined;
  }
  const token = tokenSchema.safeParse(parsed);
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length > MAX_TOKEN_LENGTH || !token.success) {
    return usage("--expect names no token this command printed.", "Run the command with --preview to get one.");
  }
  if (token.data.kind !== kind) return usage(`--expect names a token for a ${token.data.kind} change, not this one.`, "Run this command with --preview to get its token.");
  return token.data as Extract<Token, { kind: K }>;
}

/** JSON with object keys sorted at every level, so equal values give equal text. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** One change and its effect: the same change with the same effect gives the same digest, whatever the order of its lists. */
export function effectDigest(change: unknown, effect: unknown): string {
  const sortLists = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const items = value.map(sortLists);
      return items.every((item) => typeof item === "string") ? [...(items as string[])].sort() : items;
    }
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sortLists(v)]));
    return value;
  };
  return sha256(canonical(sortLists({ change, effect })));
}

// ---------------------------------------------------------------- output

interface Stamp {
  revision: number;
  epoch: string;
  catalog: number;
}
const stampOf = (view: GenuiView): Stamp => ({ revision: view.appearance.revision, epoch: view.appearance.epoch, catalog: view.catalog.revision });
const basisOf = (view: GenuiView): Basis => ({ epoch: view.appearance.epoch, revision: view.appearance.revision });

const listed = (ids: readonly string[]) => (ids.length === 0 ? "none" : ids.join(", "));
const stampLine = (before: Stamp, after?: Stamp) =>
  after === undefined || after.revision === before.revision
    ? `Revision ${before.revision} (catalog ${(after ?? before).catalog}).`
    : `Revision ${before.revision} → ${after.revision} (catalog ${after.catalog}).`;

const reply = (json: boolean, value: unknown, lines: readonly string[]): PluginCliResult => ({
  exitCode: 0,
  stdout: json ? JSON.stringify(value) : lines.join("\n"),
});

/** A write's reply before it is printed: the JSON value and the human lines. */
export interface Reply {
  value: Record<string, unknown>;
  lines: string[];
}
const replied = (value: Record<string, unknown>, lines: readonly string[]): Reply => ({ value, lines: [...lines] });
const print = (json: boolean, { value, lines }: Reply): PluginCliResult => reply(json, value, lines);

const describeSelection = (preview: SelectionPreview) => [
  `Gained (${preview.gained.length}): ${listed(preview.gained)}`,
  `Lost (${preview.lost.length}): ${listed(preview.lost)}`,
  `Rebound (${preview.rebound.length}): ${listed(preview.rebound)}`,
];
const describeCatalog = (preview: CatalogPreview) => [
  ...preview.packs.map((step) => `Pack ${step.id}: ${step.from ?? "none"} → ${step.to ?? "none"}`),
  `Added (${preview.added.length}): ${listed(preview.added)}`,
  `Updated (${preview.updated.length}): ${listed(preview.updated)}`,
  `Removed (${preview.removed.length}): ${listed(preview.removed)}`,
];

// ---------------------------------------------------------------- the head

/** The resolved library list: the person's own, a theme's, or the default. */
const librariesOf = (view: GenuiView): string[] => [...((view.appearance.values[LIBRARIES_PATH] as readonly string[] | undefined) ?? DEFAULT_LIBRARIES)];
/** Whether the person has a library list of their own (decision 7: it outranks a theme's). */
const ownsLibraries = (view: GenuiView) => Object.prototype.hasOwnProperty.call(view.appearance.layers.base, LIBRARIES_PATH);

function knownPack(view: GenuiView, id: string): void {
  if (view.catalog.packs.has(id)) return;
  refuse("unknown_pack", `No library ${id} is installed.`, `Installed: ${listed([...view.catalog.packs.keys()].sort())}. \`bb genui-next genui library list\` shows them.`);
}

/** Installed contracts outside `packId` that depend on one of its contracts, directly or not, sorted. */
export function dependantsOf(catalog: CatalogSnapshot, packId: string): string[] {
  const gone = new Set([...catalog.contracts.values()].filter((entry) => entry.packId === packId).map((entry) => entry.id));
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of catalog.contracts.values()) {
      if (gone.has(entry.id) || found.has(entry.id)) continue;
      if (entry.descriptor.dependencies.some((dep) => gone.has(dep) || found.has(dep))) {
        found.add(entry.id);
        grew = true;
      }
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------- selection writes

/**
 * A selection change planned from the head, or nothing to do. `component`
 * names the one contract a binding changes, so the result shows its alias
 * and the callable count before and after.
 */
type SelectionPlan =
  | {
      change: { set: Record<string, unknown>; inherit: string[] };
      notes: string[];
      component?: { id: string; alias: string };
      /** The effect in words, in place of the components gained, lost and rebound (a style change has none). */
      describe?: string[];
    }
  | { nothing: string };

interface WriteFlags {
  json: boolean;
  preview: boolean;
  expect: string | undefined;
}

const flagsOf = (options: { json?: boolean; preview?: boolean; expect?: string }): WriteFlags => ({
  json: options.json === true,
  preview: options.preview === true,
  expect: options.expect,
});

/** A refused selection preview or write, as the CLI reports it. */
function selectionRefusal(outcome: Exclude<SelectionOutcome, { ok: true }>, hint: string): never {
  if (outcome.code === "invalid") {
    if ("broken" in outcome && outcome.broken.length > 0) {
      return refuse(
        "broken_dependants",
        `This would leave components that depend on something it turns off unable to work: ${listed(outcome.broken)}.`,
        "Add --disable-dependants to turn them off in the same change.",
      );
    }
    return refuse("invalid", `Refused: ${outcome.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`);
  }
  if (outcome.reason === "epoch") return refuse("conflict_epoch", "BB restarted since the preview, so it no longer applies.", hint);
  if (outcome.reason === "preview") {
    return refuse("conflict_effect", `The change's effect moved since the preview (now at revision ${outcome.revision}):\n${describeSelection(outcome.preview).join("\n")}`, hint);
  }
  const paths = outcome.conflicts.map((c) => c.path);
  return refuse("conflict_path", `Changed since the preview (now at revision ${outcome.revision}): ${listed(paths)}.`, hint);
}

/**
 * A selection change, previewed or committed: the CLI's commands and the
 * manager's `genui.selection` both run this, so they make the same change and
 * refuse with the same codes. Refusals throw PluginCliErrors.
 */
export function selectionResult(genui: GenuiService, flags: Omit<WriteFlags, "json">, plan: (view: GenuiView) => SelectionPlan, disableDependants = false): Reply {
  const token = flags.expect === undefined ? null : decodeToken(flags.expect, "selection");
  const view = genui.read();
  const before = stampOf(view);
  const planned = plan(view);
  if ("nothing" in planned) return replied({ ok: true, changed: false, stamp: before, reason: planned.nothing }, [`Nothing to change: ${planned.nothing}`, stampLine(before)]);

  let { change } = planned;
  const notes = [...planned.notes];
  let turnedOff: string[] = [];
  const previewAt = (expected: Basis) => genui.preview({ expected, ...change });

  // The preview at the head, against the token's basis when there is one.
  const expected: Basis = token === null ? basisOf(view) : token.basis;
  const again = token === null ? "Run it again to review the new preview." : "Run it with --preview to review the new effect and get a new token.";
  let shown = previewAt(expected);
  if (!shown.ok && shown.code === "invalid" && "broken" in shown && shown.broken.length > 0 && disableDependants) {
    turnedOff = [...shown.broken].sort();
    change = { ...change, set: { ...change.set, ...Object.fromEntries(turnedOff.map((id) => [componentPath(id), false])) } };
    shown = previewAt(expected);
  }
  if (!shown.ok) return selectionRefusal(shown, again);
  if (!("preview" in shown)) throw new Error("A selection preview answered without its effect.");
  if (turnedOff.length > 0) {
    notes.push(
      `Turned off so nothing breaks: ${listed(turnedOff)}. They stay off if you change back; ${turnedOff
        .map((id) => `\`bb genui-next theme inherit ${componentPath(id)}\``)
        .join(", ")} returns each to its default.`,
    );
  }
  const effect = shown.preview;
  const described = planned.describe ?? describeSelection(effect);
  const digest = effectDigest(change, effect);
  const result = { change, preview: effect, turnedOff, notes };
  const callableBefore = view.active.counts.callable;
  /** The bound component's alias and the callable count before and after, for a binding. */
  const counted = (after: number) =>
    planned.component === undefined
      ? { fields: {}, lines: [] }
      : {
          fields: { alias: planned.component.alias, callable: { before: callableBefore, after } },
          lines: [`${planned.component.alias} (${planned.component.id}): ${callableBefore} callable before, ${after} after.`],
        };

  if (flags.preview) {
    const issued = encodeToken({ v: 1, kind: "selection", basis: basisOf(view), digest });
    const count = counted(callableBefore + effect.gained.length - effect.lost.length);
    return replied({ ok: true, changed: false, stamp: before, ...result, ...count.fields, token: issued }, [
      `Preview at revision ${before.revision}:`,
      ...described,
      ...count.lines,
      ...notes,
      stampLine(before),
      `To commit exactly this: --expect ${issued}`,
    ]);
  }
  if (token !== null && token.digest !== digest) {
    // The effect was previewed at the head, so the head's basis and this digest commit it.
    const issued = encodeToken({ v: 1, kind: "selection", basis: basisOf(view), digest });
    return refuse(
      "conflict_effect",
      `The change's effect moved since the preview (now at revision ${before.revision}):\n${described.join("\n")}`,
      `To commit this effect instead: --expect ${issued}`,
    );
  }
  const outcome = genui.write({ expected, ...change, preview: effect });
  if (!outcome.ok) return selectionRefusal(outcome, again);
  const head = genui.read();
  const after = stampOf(head);
  const count = counted(head.active.counts.callable);
  return replied({ ok: true, changed: outcome.changed, stamp: after, revision: { before: before.revision, after: after.revision }, ...result, ...count.fields }, [
    ...described,
    ...count.lines,
    ...notes,
    outcome.changed ? stampLine(before, after) : `Nothing changed. ${stampLine(before)}`,
  ]);
}

function selectionWrite(genui: GenuiService, flags: WriteFlags, plan: (view: GenuiView) => SelectionPlan, disableDependants = false): PluginCliResult {
  return print(flags.json, selectionResult(genui, flags, plan, disableDependants));
}

const firstOwnList = (view: GenuiView): string[] =>
  ownsLibraries(view) ? [] : ["Your library list is now your own; `bb genui-next theme inherit genui.libraries` gives it back to the theme."];

const libraryChange = (list: string[]) => ({ set: { [LIBRARIES_PATH]: list }, inherit: [] as string[] });

export function planEnable(view: GenuiView, packs: readonly string[]): SelectionPlan {
  packs.forEach((id) => knownPack(view, id));
  const list = librariesOf(view);
  const adding = [...new Set(packs)].filter((id) => !list.includes(id));
  if (adding.length === 0) return { nothing: `${listed([...packs])} ${packs.length === 1 ? "is" : "are"} already on.` };
  return { change: libraryChange([...list, ...adding]), notes: firstOwnList(view) };
}

export function planDisable(view: GenuiView, packs: readonly string[]): SelectionPlan {
  packs.forEach((id) => knownPack(view, id));
  const list = librariesOf(view);
  const next = list.filter((id) => !packs.includes(id));
  if (next.length === list.length) return { nothing: `${listed([...packs])} ${packs.length === 1 ? "is" : "are"} already off.` };
  return { change: libraryChange(next), notes: firstOwnList(view) };
}

export function planSwap(view: GenuiView, from: string, to: string): SelectionPlan {
  if (from === to) return usage("Swap names two different libraries.", "`bb genui-next genui library swap <old> <new>`.");
  knownPack(view, from);
  knownPack(view, to);
  const list = librariesOf(view);
  if (!list.includes(from)) return refuse("not_on", `${from} is not on, so there is nothing to swap out.`, `\`bb genui-next genui library enable ${to}\` turns ${to} on.`);
  if (list.includes(to)) return refuse("already_on", `${to} is already on.`, `\`bb genui-next genui library disable ${from}\` turns ${from} off.`);
  const notes = firstOwnList(view);
  const why = view.catalog.unavailablePacks.get(to);
  if (why !== undefined) notes.unshift(`Warning: ${to} is installed but cannot be used here (${why}); it adds nothing.`);
  return { change: libraryChange(list.map((id) => (id === from ? to : id))), notes };
}

/** Turns components on or off by their own choice, in one change; their libraries stay as they are. */
export function planComponents(view: GenuiView, ids: readonly string[], on: boolean): SelectionPlan {
  for (const id of ids) {
    if (!view.catalog.contracts.has(id)) refuse("unknown_component", `No component ${id} is installed.`, "`bb genui-next genui component list` shows them.");
  }
  const choiceOf = (id: string) => (view.appearance.values[componentPath(id)] as boolean | undefined) ?? view.catalog.contracts.get(id)!.descriptor.enabledByDefault;
  const changing = [...new Set(ids)].filter((id) => choiceOf(id) !== on);
  const state = on ? "on" : "off";
  if (changing.length === 0) return { nothing: `${listed([...ids])} ${ids.length === 1 ? "is" : "are"} already ${state}.` };
  return { change: { set: Object.fromEntries(changing.map((id) => [componentPath(id), on])), inherit: [] }, notes: [] };
}

export function planBind(view: GenuiView, id: string, implementation: string): SelectionPlan {
  const entry = view.catalog.contracts.get(id);
  if (entry === undefined) return refuse("unknown_component", `No component ${id} is installed.`, "`bb genui-next genui component list` shows them.");
  const canonical = entry.implementations[0]!;
  const known = entry.implementations.map((i) => i.implementationId);
  const path = bindingPath(id);
  const component = { id, alias: entry.alias };
  const stored = Object.prototype.hasOwnProperty.call(view.appearance.layers.base, path);
  if (implementation === "canonical" || implementation === canonical.implementationId) {
    if (!stored) return { nothing: `${id} already uses its canonical implementation, ${canonical.implementationId}.` };
    return { change: { set: {}, inherit: [path] }, notes: [`${id} goes back to its canonical implementation, ${canonical.implementationId}.`], component };
  }
  const chosen = entry.implementations.find((i) => i.implementationId === implementation);
  if (chosen === undefined) return refuse("unknown_implementation", `${id} has no implementation ${implementation}.`, `Its implementations: ${listed(known)} (or canonical).`);
  if (!chosen.available) return refuse("unavailable_implementation", `${implementation} cannot render ${id} here.`, `Its usable implementations: ${listed(entry.implementations.filter((i) => i.available).map((i) => i.implementationId))}.`);
  if (stored && view.appearance.layers.base[path] === implementation) return { nothing: `${id} is already bound to ${implementation}.` };
  return { change: { set: { [path]: implementation }, inherit: [] }, notes: [], component };
}

// ---------------------------------------------------------------- style

const isLeaf = (leaf: string): leaf is StyleLeaf => (STYLE_LEAF_NAMES as readonly string[]).includes(leaf);

/**
 * One style setting, shared or for one component: set to `value`, or given
 * back with `null` (a shared setting to the theme or the default, a
 * component's to what it inherits). `genui style set` and `style inherit`
 * and the manager's `genui.style.set` all plan with this, so they refuse the
 * same values with the same codes and write the same path. "Your own" is
 * what the store's inherit removes (manager.ts, `styleCell`).
 */
export function planStyle(view: GenuiView, leaf: string, value: string | null, component?: string): SelectionPlan {
  if (!isLeaf(leaf)) return refuse("invalid", `There is no style setting ${leaf}.`, `The settings: ${STYLE_LEAF_NAMES.join(", ")}.`);
  const choices = STYLE_LEAVES[leaf] as readonly string[];
  if (value !== null && !choices.includes(value)) return refuse("invalid", `${leaf} has no value ${value}; its values are ${choices.join(", ")}.`);
  if (component !== undefined) {
    const contract = view.catalog.contracts.get(component);
    if (contract === undefined) return refuse("unknown_component", `No component ${component} is installed.`, "`bb genui-next genui component list` shows them.");
    if (!contract.descriptor.style.includes(leaf)) {
      const uses = STYLE_LEAF_NAMES.filter((other) => contract.descriptor.style.includes(other));
      return refuse("unsupported", `${component} does not use the ${leaf} setting.`, uses.length === 0 ? `${component} uses no style settings.` : `It uses: ${uses.join(", ")}.`);
    }
  }
  const path = component === undefined ? stylePath(leaf) : componentStylePath(component, leaf);
  const where = component === undefined ? `Shared ${leaf}` : `${leaf} for ${component}`;
  const cell = styleCell(view, path, STYLE_DEFAULTS[leaf]);
  const now =
    cell === null
      ? "inherited from the shared setting"
      : `${cell.value}, ${cell.source === "own" ? "your own" : cell.source === "theme" ? "from the theme" : "the default"}`;
  if (value === null) {
    if (cell?.own !== true) return { nothing: `${where} is not your own setting, so there is nothing to give back.` };
    return { change: { set: {}, inherit: [path] }, notes: [], describe: [`${where}: ${now} → given back.`] };
  }
  if (cell?.own === true && cell.value === value) return { nothing: `${where} is already ${value}.` };
  return { change: { set: { [path]: value }, inherit: [] }, notes: [], describe: [`${where}: ${now} → ${value}, your own.`] };
}

// ---------------------------------------------------------------- catalog writes

/**
 * A refused catalog preview or write, as the CLI reports it, in the catalog's
 * order: a built-in first, then a dependency the change would leave missing
 * (named by `dependants`), then any other issue.
 */
function catalogRefusal(outcome: Exclude<CatalogOutcome, { ok: true }>, hint: string, dependants?: () => never): never {
  if (outcome.code === "invalid") {
    const builtin = outcome.issues.find((issue) => issue.code === "builtin-pack");
    if (builtin !== undefined) return refuse("builtin", builtin.message, "`bb genui-next genui library disable` turns it off instead.");
    if (dependants !== undefined && outcome.issues.some((issue) => issue.code === "missing-dependency")) return dependants();
    return refuse("invalid", `Refused:\n${outcome.issues.map((issue) => `- ${issue.code}${issue.path ? ` at ${issue.path}` : ""}: ${issue.message}`).join("\n")}`);
  }
  if (outcome.reason === "revision") {
    return refuse("conflict_pack", `Libraries moved since the preview: ${outcome.packs.map((p) => `${p.id} ${p.expected ?? "none"} → now ${p.actual ?? "none"}`).join(", ")}.`, hint);
  }
  return refuse("conflict_effect", `The change's effect moved since the preview:\n${describeCatalog(outcome.preview).join("\n")}`, hint);
}

interface CatalogPlanned<X extends object> {
  /** The packs the change is locked to, at the head. */
  packs: Record<string, number | null>;
  /** What the digest names besides the effect. */
  change: unknown;
  preview(packs: Record<string, number | null>): CatalogOutcome<X>;
  commit(packs: Record<string, number | null>, preview: CatalogPreview): CatalogOutcome<X>;
  describe(outcome: Extract<CatalogOutcome<X>, { ok: true }>): string[];
  /** Refuses, by name, a change that would leave a dependency missing. */
  dependants?: () => never;
  /** Shown with the preview and the result. */
  notes: string[];
  extra?: Record<string, unknown>;
}

/** A catalog change, previewed or committed, for the CLI and the manager alike; see selectionResult. */
export function catalogResult<X extends object>(genui: GenuiService, flags: Omit<WriteFlags, "json">, plan: (view: GenuiView) => CatalogPlanned<X>): Reply {
  const token = flags.expect === undefined ? null : decodeToken(flags.expect, "catalog");
  const view = genui.read();
  const before = stampOf(view);
  const planned = plan(view);
  const packs = token === null ? planned.packs : { ...planned.packs, ...token.basis.packs };
  const again = token === null ? "Run it again to review the new preview." : "Run it with --preview to review the new effect and get a new token.";
  const shown = planned.preview(packs);
  if (!shown.ok) return catalogRefusal(shown, again, planned.dependants);
  const { revision: _revision, changed: _changed, expected: _expected, ok: _ok, ...effect } = shown;
  const digest = effectDigest(planned.change, effect);
  // The effect: the preview and what the outcome adds (a definition's contract ID and revision).
  const result = { ...effect, notes: planned.notes, ...planned.extra };

  if (flags.preview) {
    const issued = encodeToken({ v: 1, kind: "catalog", basis: { packs: planned.packs }, digest });
    return replied({ ok: true, changed: false, stamp: before, ...result, token: issued }, [
      `Preview at catalog revision ${before.catalog}:`,
      ...planned.describe(shown),
      ...planned.notes,
      stampLine(before),
      `To commit exactly this: --expect ${issued}`,
    ]);
  }
  if (token !== null && token.digest !== digest) {
    const issued = encodeToken({ v: 1, kind: "catalog", basis: { packs: planned.packs }, digest });
    return refuse(
      "conflict_effect",
      `The change's effect moved since the preview (now at catalog revision ${before.catalog}):\n${planned.describe(shown).join("\n")}`,
      `To commit this effect instead: --expect ${issued}`,
    );
  }
  const done = planned.commit(packs, shown.preview);
  if (!done.ok) return catalogRefusal(done, again, planned.dependants);
  const after = stampOf(genui.read());
  return replied({ ok: true, changed: done.changed, stamp: after, revision: { before: before.revision, after: after.revision }, ...result }, [
    ...planned.describe(done),
    ...planned.notes,
    done.changed ? stampLine(before, after) : `Nothing changed. ${stampLine(before)}`,
  ]);
}

function catalogWrite<X extends object>(genui: GenuiService, flags: WriteFlags, plan: (view: GenuiView) => CatalogPlanned<X>): PluginCliResult {
  return print(flags.json, catalogResult(genui, flags, plan));
}

export function planRemovePack(genui: GenuiService, view: GenuiView, packId: string): CatalogPlanned<object> {
  knownPack(view, packId);
  // The catalog refuses to leave a dependency missing; the refusal names the components that need it.
  const dependants = () => {
    const named = dependantsOf(view.catalog, packId).map((id) => `${id} (${view.catalog.contracts.get(id)!.packId})`);
    return refuse("has_dependants", `Components in other libraries depend on ${packId}: ${listed(named)}.`, "Remove those libraries first, or keep this one and turn it off with `bb genui-next genui library disable`.");
  };
  const change = (packs: Record<string, number | null>) => [{ op: "remove" as const, packId, expected: packs[packId] ?? undefined }];
  return {
    packs: { [packId]: view.catalog.packs.get(packId)!.revision },
    change: { op: "remove", packId },
    preview: (packs) => genui.previewCatalog(change(packs)),
    commit: (packs, preview) => genui.changeCatalog(change(packs), preview),
    describe: (outcome) => describeCatalog(outcome.preview),
    dependants,
    notes: [],
  };
}

/** The Custom pack's revision at the head; null before the first definition. */
const customRevision = (view: GenuiView) => view.catalog.packs.get(CUSTOM_PACK_ID)?.revision ?? null;

function planSaveDefinition(genui: GenuiService, view: GenuiView, definition: unknown): CatalogPlanned<{ contractId: string; definitionRevision: number }> {
  return {
    packs: { [CUSTOM_PACK_ID]: customRevision(view) },
    change: { op: "save", definition: sha256(canonical(definition)) },
    preview: (packs) => genui.previewDefinition(definition, packs[CUSTOM_PACK_ID] ?? null),
    commit: (packs, preview) => genui.saveDefinition(definition, packs[CUSTOM_PACK_ID] ?? null, preview),
    describe: (outcome) => [`Definition ${outcome.contractId}, revision ${outcome.definitionRevision}:`, ...describeCatalog(outcome.preview)],
    notes: [],
  };
}

function planRemoveDefinition(genui: GenuiService, view: GenuiView, contractId: string): CatalogPlanned<object> {
  const entry = view.catalog.contracts.get(contractId);
  if (entry === undefined) return refuse("unknown_component", `No component ${contractId} is installed.`, "`bb genui-next genui component list` shows them.");
  if (entry.packId !== CUSTOM_PACK_ID) {
    return refuse("not_custom", `${contractId} belongs to the ${entry.packId} library, not your Custom definitions.`, `\`bb genui-next genui library remove ${entry.packId}\` removes the whole library.`);
  }
  return {
    packs: { [CUSTOM_PACK_ID]: customRevision(view) },
    change: { op: "remove-definition", contractId },
    preview: (packs) => genui.previewRemoveDefinition(contractId, packs[CUSTOM_PACK_ID] ?? null),
    commit: (packs, preview) => genui.removeDefinition(contractId, packs[CUSTOM_PACK_ID] ?? null, preview),
    describe: (outcome) => describeCatalog(outcome.preview),
    notes: [],
  };
}

/** Reads one definition file the way `library import` reads pack files, and parses it. */
async function readDefinition(path: string, cwd: string | undefined): Promise<unknown> {
  const read = await readPackFiles([path], cwd);
  if (!read.ok) return refuse("invalid", read.issues.map((issue) => issue.message).join("; "));
  const source = read.sources[0]!;
  try {
    return JSON.parse(source.kind === "file" ? source.text : "");
  } catch (error) {
    return refuse("invalid", `${path} is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------- reads

export interface LibraryRow {
  id: string;
  name: string;
  revision: number;
  on: boolean;
  available: boolean;
  reason: string | null;
  installed: number;
  callable: number;
}

export function libraryRows(view: GenuiView): LibraryRow[] {
  const on = new Set(librariesOf(view));
  return [...view.catalog.packs.values()].map((pack) => {
    const counts = view.active.counts.byPack.get(pack.id) ?? { installed: 0, callable: 0 };
    const reason = view.catalog.unavailablePacks.get(pack.id) ?? null;
    return { id: pack.id, name: pack.name, revision: pack.revision, on: on.has(pack.id), available: reason === null, reason, installed: counts.installed, callable: counts.callable };
  });
}

export interface ComponentRow {
  id: string;
  alias: string;
  packId: string;
  callable: boolean;
  status: string;
  reason: string | null;
  /** The implementation that serves it. */
  implementation: string;
  /** The implementation chosen for it, when one is. */
  requested: string | null;
}

export function componentRows(view: GenuiView): ComponentRow[] {
  return [...view.active.entries.values()].map((entry) => ({
    id: entry.id,
    alias: entry.alias,
    packId: entry.packId,
    callable: entry.callable,
    status: entry.status,
    reason: entry.reason ?? null,
    implementation: entry.implementation.implementationId,
    requested: (view.appearance.values[bindingPath(entry.id)] as string | undefined) ?? null,
  }));
}

/** Every chosen binding, as the appearance values hold them. */
const bindingsOf = (view: GenuiView): Record<string, string> =>
  Object.fromEntries(
    Object.entries(view.appearance.values)
      .filter(([path]) => path.startsWith(BINDINGS_PREFIX))
      .map(([path, value]) => [path.slice(BINDINGS_PREFIX.length), value as string])
      .sort(([a], [b]) => (a! < b! ? -1 : 1)),
  );

// ---------------------------------------------------------------- the commands

const jsonOption = { json: { type: "boolean" as const, description: "Emit machine-readable JSON" } };
const writeOptions = {
  ...jsonOption,
  preview: { type: "boolean" as const, description: "Show the effect and a token, and change nothing" },
  expect: {
    type: "string" as const,
    description: "Commit only what this token from --preview showed; it names one preview and grants nothing, since every check runs again",
    placeholder: "TOKEN",
  },
};
const writeConstraints = [{ kind: "at-most-one" as const, options: ["preview", "expect"] }];
const dependantsOption = {
  "disable-dependants": {
    type: "boolean" as const,
    description: "Turn off, in the same change, components that would stop working; they stay off afterwards",
  },
};

type DetailsBrief = DetailsAnswer["dependencies"][number];

const BUILTIN_IDS: ReadonlySet<string> = new Set(BUILTIN_PACKS.map((pack) => pack.id));

/** The manager's filters as `component list` takes them (manager-model.ts, `matches`). */
const filterOptions = {
  search: { type: "string" as const, description: "Only components whose name, ID, library or purpose contains this text (any case)", placeholder: "TEXT" },
  library: { type: "string" as const, aliases: ["pack"], description: "Only this library's components", placeholder: "ID" },
  type: { type: "enum" as const, values: ["native", "recipe"], description: "Only native components or only recipes" },
  origin: { type: "enum" as const, values: ["builtin", "installed", "custom"], description: "Only components from built-in, installed or Custom libraries" },
  status: { type: "enum" as const, values: ["active", "inactive", "unavailable"], description: "Only active, inactive (off, or held back by a library or a dependency) or unavailable components" },
  overridden: { type: "boolean" as const, description: "Only components with your own choice, binding or style" },
  callable: { type: "boolean" as const, description: "Only callable components (the same as --status active)" },
};

const styleValues = STYLE_LEAF_NAMES.map((leaf) => `${leaf}: ${STYLE_LEAVES[leaf].join(", ")}`).join("; ");
const componentOption = {
  component: { type: "string" as const, description: "Only for this component (its contract ID); it must use the setting", placeholder: "ID" },
};

/** An example as a fence a reply could hold, or why it cannot be written. */
const exampleLines = (example: { title: string; code: string | null; reason: string | null }) =>
  example.code === null ? [`${example.title}: cannot be written (${example.reason})`] : [`${example.title}:`, "```openui-lang", example.code, "```"];

export function genuiCommands(genui: GenuiService, builtins: ReadonlySet<string> = BUILTIN_IDS): Record<string, PluginCliCommand> {
  return {
    "genui library list": cliCommand({
      summary: "List the installed component libraries: on or off, usable here or not, and how many components each makes callable",
      options: { ...jsonOption },
      run: (input) => {
        const view = genui.read();
        const rows = libraryRows(view);
        const stamp = stampOf(view);
        const total = view.active.counts;
        return reply(input.options.json === true, { stamp, libraries: rows, totals: { installed: total.installed, callable: total.callable } }, [
          ...rows.map(
            (row) =>
              `${row.id}  ${row.on ? "on" : "off"}  revision ${row.revision}  ${row.callable} of ${row.installed} callable${row.available ? "" : `  (cannot be used here: ${row.reason})`}`,
          ),
          `Total: ${total.callable} of ${total.installed} components callable.`,
          stampLine(stamp),
        ]);
      },
    }),

    "genui component list": cliCommand({
      summary: "List the installed components: whether each is callable, why not, and which implementation serves it; the manager's filters narrow the rows, never the totals",
      options: { ...jsonOption, ...filterOptions },
      run: (input) => {
        const view = genui.read();
        const all = componentRows(view);
        const { options } = input;
        const filters: Filters = {
          query: options.search ?? "",
          library: options.library ?? "all",
          type: (options.type as Filters["type"] | undefined) ?? "all",
          origin: (options.origin as Filters["origin"] | undefined) ?? "all",
          status: (options.status as Filters["status"] | undefined) ?? "all",
          overridden: options.overridden === true,
        };
        const managed = new Map(projectManager(view, builtins).components.map((row) => [row.id, row]));
        const rows = all
          .filter((row) => matches(managed.get(row.id)!, filters) && (options.callable !== true || row.callable))
          .map((row) => {
            const { library, kind, origin, purpose, overridden } = managed.get(row.id)!;
            return { ...row, library, kind, origin, purpose, overridden };
          });
        const stamp = stampOf(view);
        const totals = { installed: all.length, callable: view.active.callable.length };
        return reply(
          input.options.json === true,
          { stamp, components: rows, callable: [...view.active.callable], bindings: bindingsOf(view), totals },
          [
            ...rows.map(
              (row) =>
                `${row.id}  ${row.alias}  ${row.callable ? "callable" : `${row.status}: ${row.reason}`}  via ${row.implementation}${
                  row.requested !== null && row.requested !== row.implementation ? ` (chose ${row.requested}, which cannot serve it)` : ""
                }`,
            ),
            `Showing ${rows.length}; ${totals.callable} of ${totals.installed} components callable.`,
            stampLine(stamp),
          ],
        );
      },
    }),

    "genui library show": cliCommand({
      summary: "One library as the manager shows it: its version and origin, on or off and why it cannot be used, its components, and those in other libraries that depend on it",
      positionals: [{ name: "pack", description: "The library ID", required: true }],
      options: { ...jsonOption },
      run: (input) => {
        const view = genui.read();
        const id = input.positionals.pack as string;
        knownPack(view, id);
        const manager = projectManager(view, builtins);
        const library = manager.libraries.find((row) => row.id === id)!;
        const components = manager.components.filter((row) => row.packId === id);
        const dependants = dependantsOf(view.catalog, id);
        return reply(input.options.json === true, { stamp: manager.stamp, library, components, dependants }, [
          `${library.name} (${library.id}) ${library.version}, revision ${library.revision}, ${ORIGIN_LABELS[library.origin]}.`,
          `${library.on ? "On" : "Off"}${library.available ? "" : `; cannot be used here: ${library.reason}`}. ${library.active} of ${library.installed} components active.`,
          ...(library.removable ? [] : [`Built in: it cannot be removed; \`bb genui-next genui library disable ${id}\` turns it off.`]),
          `Components (${components.length}):`,
          ...components.map((row) => `  ${row.alias} (${row.id})  ${TYPE_LABELS[row.kind]}  ${statusText(row)}`),
          `Depended on by components in other libraries: ${listed(dependants)}.`,
          stampLine(manager.stamp),
        ]);
      },
    }),

    "genui component show": cliCommand({
      summary: "One component as the manager shows it, active or not: its state and why, signature, implementations and versions, dependencies and dependants, style, examples and source",
      positionals: [{ name: "id", description: "The component's contract ID, e.g. core/table@1", required: true }],
      options: { ...jsonOption },
      run: (input) => {
        const view = genui.read();
        const id = input.positionals.id as string;
        const details = projectDetails(view, id);
        if (details === null) return refuse("unknown_component", `No component ${id} is installed.`, "`bb genui-next genui component list` shows them.");
        const manager = projectManager(view, builtins);
        const component = manager.components.find((row) => row.id === id)!;
        const style = manager.style.perComponent[id] ?? {};
        const brief = (rows: DetailsBrief[]) => listed(rows.map((row) => `${row.alias} (${row.id}, ${row.status})`));
        return reply(input.options.json === true, { stamp: manager.stamp, component, details, style }, [
          `${component.alias} (${id}), ${component.library} library: ${statusText(component)}.`,
          `${TYPE_LABELS[component.kind]}, ${ORIGIN_LABELS[component.origin]}${component.overridden ? ", with your own choice, binding or style" : ""}.`,
          `Purpose: ${component.purpose}`,
          `Signature: ${details.signature}`,
          `Serving: ${details.implementation}${details.binding === null ? "" : ` (you chose ${details.binding})`}.`,
          `Implementations: ${listed(details.implementations.map((i) => `${i.id} ${i.version}${i.canonical ? " (canonical)" : ""}${i.available ? "" : " (cannot render here)"}`))}.`,
          `Depends on: ${brief(details.dependencies)}.`,
          `Depended on by: ${brief(details.dependants)}.`,
          `Style settings: ${component.style.length === 0 ? "none" : component.style.map((leaf) => (style[leaf] === undefined ? leaf : `${leaf} ${style[leaf]!.value} (${style[leaf]!.source})`)).join(", ")}.`,
          `Examples: ${listed(details.examples.map((example) => example.title))}; \`bb genui-next genui component preview ${id}\` writes them as fences.`,
          "Source:",
          details.source,
          ...(details.definition === null ? [] : ["Definition (the form `genui component save` takes):", details.definition]),
          stampLine(manager.stamp),
        ]);
      },
    }),

    "genui component preview": cliCommand({
      summary: "A component's examples as the manager previews them, written as fences, with it and what it needs turned on in memory only; nothing is written",
      positionals: [{ name: "id", description: "The component's contract ID, e.g. core/table@1", required: true }],
      options: { ...jsonOption },
      run: (input) => {
        const view = genui.read();
        const id = input.positionals.id as string;
        const entry = view.active.entries.get(id);
        if (entry === undefined) return refuse("unknown_component", `No component ${id} is installed.`, "`bb genui-next genui component list` shows them.");
        const shown = projectPreview(view, view.catalog, id);
        if (!shown.ok) return refuse("invalid", shown.issues.map((issue) => issue.message).join("; "));
        const stamp = stampOf(view);
        return reply(input.options.json === true, { stamp, id, active: shown.active, examples: shown.examples }, [
          `${entry.alias} (${id})${shown.active ? "" : ": not active now; this is how it draws if it were on"}.`,
          ...(shown.examples.length === 0 ? ["It has no examples."] : shown.examples.flatMap(exampleLines)),
          stampLine(stamp),
        ]);
      },
    }),

    "genui library enable": cliCommand({
      summary: "Turn libraries on, in one change",
      positionals: [{ name: "packs", description: "Library IDs", required: true, variadic: true }],
      options: writeOptions,
      constraints: writeConstraints,
      run: (input) => selectionWrite(genui, flagsOf(input.options), (view) => planEnable(view, input.positionals.packs as string[])),
    }),

    "genui library disable": cliCommand({
      summary: "Turn libraries off, in one change; their components keep their own choices",
      positionals: [{ name: "packs", description: "Library IDs", required: true, variadic: true }],
      options: { ...writeOptions, ...dependantsOption },
      constraints: writeConstraints,
      run: (input) =>
        selectionWrite(genui, flagsOf(input.options), (view) => planDisable(view, input.positionals.packs as string[]), input.options["disable-dependants"] === true),
    }),

    "genui library swap": cliCommand({
      summary: "Turn one library off and another on, in one change, showing the components gained and lost",
      positionals: [
        { name: "old", description: "The library to turn off", required: true },
        { name: "new", description: "The library to turn on in its place", required: true },
      ],
      options: { ...writeOptions, ...dependantsOption },
      constraints: writeConstraints,
      run: (input) =>
        selectionWrite(
          genui,
          flagsOf(input.options),
          (view) => planSwap(view, input.positionals.old as string, input.positionals.new as string),
          input.options["disable-dependants"] === true,
        ),
    }),

    "genui library remove": cliCommand({
      summary: "Uninstall a library; refused, naming them, while components in other libraries depend on it",
      positionals: [{ name: "pack", description: "The library ID", required: true }],
      options: writeOptions,
      constraints: writeConstraints,
      run: (input) => catalogWrite(genui, flagsOf(input.options), (view) => planRemovePack(genui, view, input.positionals.pack as string)),
    }),

    "genui component bind": cliCommand({
      summary: "Choose the implementation that renders a component; `canonical` gives back the default",
      positionals: [
        { name: "id", description: "The component's contract ID, e.g. core/table@1", required: true },
        { name: "implementation", description: "An implementation ID the component lists, or canonical", required: true },
      ],
      options: writeOptions,
      constraints: writeConstraints,
      run: (input) => selectionWrite(genui, flagsOf(input.options), (view) => planBind(view, input.positionals.id as string, input.positionals.implementation as string)),
    }),

    "genui component enable": cliCommand({
      summary: "Turn components on, in one change; a component in a library that is off stays unusable until the library is on",
      positionals: [{ name: "ids", description: "Contract IDs, e.g. core/table@1", required: true, variadic: true }],
      options: writeOptions,
      constraints: writeConstraints,
      run: (input) => selectionWrite(genui, flagsOf(input.options), (view) => planComponents(view, input.positionals.ids as string[], true)),
    }),

    "genui component disable": cliCommand({
      summary: "Turn components off, in one change; their libraries stay on",
      positionals: [{ name: "ids", description: "Contract IDs, e.g. core/table@1", required: true, variadic: true }],
      options: { ...writeOptions, ...dependantsOption },
      constraints: writeConstraints,
      run: (input) =>
        selectionWrite(genui, flagsOf(input.options), (view) => planComponents(view, input.positionals.ids as string[], false), input.options["disable-dependants"] === true),
    }),

    "genui component save": cliCommand({
      summary: "Save a custom component definition from a JSON file into your Custom library",
      positionals: [{ name: "file", description: "The definition file; relative to the current directory", required: true }],
      options: writeOptions,
      constraints: writeConstraints,
      run: async (input, ctx: PluginCliContext) => {
        const flags = flagsOf(input.options);
        if (flags.expect !== undefined) decodeToken(flags.expect, "catalog");
        const definition = await readDefinition(input.positionals.file as string, ctx.cwd);
        return catalogWrite(genui, flags, (view) => planSaveDefinition(genui, view, definition));
      },
    }),

    "genui component remove": cliCommand({
      summary: "Remove a custom component definition; replies that used it still read",
      positionals: [{ name: "id", description: "The definition's contract ID, e.g. custom/status@1", required: true }],
      options: writeOptions,
      constraints: writeConstraints,
      run: (input) => catalogWrite(genui, flagsOf(input.options), (view) => planRemoveDefinition(genui, view, input.positionals.id as string)),
    }),

    "genui style set": cliCommand({
      summary: "Set one style setting for every component, or with --component for one; the manager's Style section makes the same change",
      positionals: [
        { name: "setting", description: `The setting: ${STYLE_LEAF_NAMES.join(", ")}`, required: true },
        { name: "value", description: `One of its values (${styleValues})`, required: true },
      ],
      options: { ...writeOptions, ...componentOption },
      constraints: writeConstraints,
      run: (input) =>
        selectionWrite(genui, flagsOf(input.options), (view) =>
          planStyle(view, input.positionals.setting as string, input.positionals.value as string, input.options.component),
        ),
    }),

    "genui style inherit": cliCommand({
      summary: "Remove your own value for one style setting: a shared one goes back to the theme or the default, a component's to the shared setting",
      positionals: [{ name: "setting", description: `The setting: ${STYLE_LEAF_NAMES.join(", ")}`, required: true }],
      options: { ...writeOptions, ...componentOption },
      constraints: writeConstraints,
      run: (input) => selectionWrite(genui, flagsOf(input.options), (view) => planStyle(view, input.positionals.setting as string, null, input.options.component)),
    }),
  };
}
