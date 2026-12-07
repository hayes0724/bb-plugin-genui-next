// genui.manager.preview: what the manager draws for one component, in memory
// only. Server only.
//
// The answer is the active set a fence would render against if the component
// were on: the head's choices, plus its library, itself, everything it
// depends on and everything its examples use turned on. A draft definition
// is previewed against the head with the draft saved in memory
// (service.draftCatalog). Nothing is written, and the person's choices and
// style are the head's, so the preview shows the current style.
//
// Each example comes back as fence source (agent/examples.ts writes it the
// same way for agents), or the reason it cannot be written.
import { z } from "zod";
import { activeSetAnswerSchema, projectActiveSet } from "./active-answer";
import { resolveActiveSet } from "./active-set";
import { writeExample } from "./agent/examples";
import type { CatalogSnapshot } from "./catalog";
import { componentPath, DEFAULT_LIBRARIES, LIBRARIES_PATH } from "./paths";
import type { ExampleNode } from "./schema";
import { selectionFromValues } from "./selection";
import type { GenuiService, GenuiView } from "./service";

const issueSchema = z.strictObject({ code: z.string(), path: z.string(), message: z.string() });

export const previewAnswerSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    id: z.string(),
    /** Whether the component is active now; when not, the view labels the sample "Preview if enabled". */
    active: z.boolean(),
    answer: activeSetAnswerSchema,
    examples: z.array(z.strictObject({ title: z.string(), code: z.string().nullable(), reason: z.string().nullable() })),
  }),
  z.strictObject({ ok: z.literal(false), issues: z.array(issueSchema) }),
]);
export type PreviewAnswer = z.infer<typeof previewAnswerSchema>;

const isNode = (value: unknown): value is ExampleNode => typeof value === "object" && value !== null && typeof (value as ExampleNode).use === "string";

/** Contract IDs the examples' slot values use, at any depth. */
function usedByExamples(values: readonly Record<string, unknown>[]): string[] {
  const found: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isNode(value)) return;
    found.push(value.use);
    Object.values(value.props).forEach(visit);
  };
  values.forEach((props) => Object.values(props).forEach(visit));
  return found;
}

/** The answer and examples for `id` in `catalog`, under the head's choices with it and what it needs turned on. */
export function projectPreview(view: GenuiView, catalog: CatalogSnapshot, id: string): PreviewAnswer {
  const contract = catalog.contracts.get(id);
  if (contract === undefined) return { ok: false, issues: [{ code: "unknown_component", path: "", message: `No component ${id} is installed.` }] };

  // Itself, its dependencies (transitively), and what its examples use, with their own dependencies.
  const needed = new Set<string>();
  const need = (other: string) => {
    if (needed.has(other)) return;
    const entry = catalog.contracts.get(other);
    if (entry === undefined) return;
    needed.add(other);
    entry.descriptor.dependencies.forEach(need);
  };
  need(id);
  usedByExamples(contract.descriptor.examples.map((example) => example.props)).forEach(need);

  const { appearance } = view;
  const listed = (appearance.values[LIBRARIES_PATH] as readonly string[] | undefined) ?? DEFAULT_LIBRARIES;
  const libraries = new Set(listed);
  const values: Record<string, unknown> = { ...appearance.values };
  for (const other of needed) {
    libraries.add(catalog.contracts.get(other)!.packId);
    values[componentPath(other)] = true;
  }
  values[LIBRARIES_PATH] = [...libraries];

  const active = resolveActiveSet(catalog, selectionFromValues(values));
  const answer = projectActiveSet({ appearance: { epoch: appearance.epoch, seq: appearance.seq, catalogRev: catalog.revision, values }, catalog, active }, []);
  const lookup = (other: string) => {
    const entry = active.entries.get(other);
    return entry?.callable ? { alias: entry.alias, props: catalog.contracts.get(other)!.descriptor.props } : undefined;
  };
  const examples = contract.descriptor.examples.map((example) => {
    const written = writeExample(contract.descriptor, example, lookup);
    return { title: example.title, code: written.ok ? written.source : null, reason: written.ok ? null : written.reason };
  });
  return { ok: true, id, active: view.active.entries.get(id)?.callable === true, answer, examples };
}

/** A preview of an installed component, or of a definition not yet saved. */
export function previewOf(genui: GenuiService, input: { id: string } | { definition: unknown }): PreviewAnswer {
  const view = genui.read();
  if ("id" in input) return projectPreview(view, view.catalog, input.id);
  const draft = genui.draftCatalog(input.definition);
  if (!draft.ok) return { ok: false, issues: draft.issues.map((issue) => ({ code: issue.code, path: issue.path ?? "", message: issue.message })) };
  return projectPreview(view, draft.snapshot, draft.contractId);
}
