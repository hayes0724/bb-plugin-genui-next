// Synthetic packs for tests. Not part of any bundle.
import type { CatalogEnvironment } from "./catalog";
import { parseContractId, type DescriptorInput, type PackInput } from "./schema";

function pascal(text: string): string {
  return text
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

/** The default alias for a fixture contract, e.g. `core/card@1` → `CoreCardV1`. */
export function aliasFor(id: string): string {
  const parsed = parseContractId(id);
  if (!parsed) throw new Error(`bad fixture id ${id}`);
  return `${pascal(parsed.packId)}${pascal(parsed.name)}V${parsed.major}`;
}

/** A native component with one required string prop, `label`. */
export function component(id: string, overrides: Partial<DescriptorInput> = {}): DescriptorInput {
  const parsed = parseContractId(id);
  if (!parsed) throw new Error(`bad fixture id ${id}`);
  const key = `${parsed.packId}.${parsed.name}`;
  return {
    id,
    alias: aliasFor(id),
    purpose: `Show ${parsed.name}.`,
    props: [{ name: "label", type: { type: "string", maxLength: 200 }, optional: false }],
    implementation: { kind: "native", implementationId: key, rendererKey: key, version: "1.0.0" },
    examples: [{ title: "Basic", props: { label: "Hello" } }],
    ...overrides,
  };
}

export function pack(
  id: string,
  components: DescriptorInput[],
  overrides: Partial<PackInput> = {},
): PackInput {
  return {
    format: 1,
    id,
    name: id,
    owner: "tests",
    version: "1.0.0",
    revision: 1,
    minEngineVersion: "0.1.0",
    components,
    ...overrides,
  };
}

/** Every native renderer key the given packs mention, as an engine would ship. */
export function envFor(packs: PackInput[], extraKeys: string[] = []): CatalogEnvironment {
  const keys = new Set(extraKeys);
  for (const p of packs) {
    for (const c of p.components ?? []) {
      if (c.implementation.kind === "native") keys.add(c.implementation.rendererKey);
    }
    for (const b of p.bindings ?? []) keys.add(b.rendererKey);
  }
  return { engineVersion: "1.0.0", nativeRenderers: keys };
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The three-pack scale fixture: Core 40 (with Table and Card), Reports 35 (with
 * an alternate Table binding that adds no contract) and Custom 25 (with a
 * recipe built from Core). 100 unique contracts.
 */
export function threePackFixture(): PackInput[] {
  const cardProps: DescriptorInput["props"] = [
    { name: "title", type: { type: "string", maxLength: 120 }, optional: false },
    { name: "children", type: { type: "slot", multiple: true, maxItems: 20 }, optional: true },
  ];
  const tableProps: DescriptorInput["props"] = [
    {
      name: "columns",
      type: { type: "array", items: { type: "string", maxLength: 60 }, maxItems: 12 },
      optional: false,
    },
    {
      name: "rows",
      type: {
        type: "array",
        items: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 12 },
        maxItems: 200,
      },
      optional: false,
    },
  ];
  const core = [
    component("core/card@1", {
      alias: "Card",
      props: cardProps,
      examples: [
        {
          title: "Card with text",
          props: { title: "Status", children: [{ use: "core/text@1", props: { label: "OK" } }] },
        },
      ],
    }),
    component("core/text@1", { alias: "Text" }),
    component("core/table@1", {
      alias: "Table",
      props: tableProps,
      examples: [{ title: "Two rows", props: { columns: ["a"], rows: [["1"], ["2"]] } }],
    }),
  ];
  for (let i = core.length; i < 40; i++) core.push(component(`core/view-${pad(i)}@1`));

  const reports = [];
  for (let i = 0; i < 35; i++) reports.push(component(`reports/view-${pad(i)}@1`));

  const custom = [
    component("custom/status-card@1", {
      props: [
        { name: "heading", type: { type: "string", maxLength: 100 }, optional: false },
        { name: "detail", type: { type: "string", maxLength: 200 }, optional: true },
      ],
      dependencies: ["core/card@1", "core/text@1"],
      implementation: {
        kind: "recipe",
        implementationId: "custom.status-card",
        version: "1.0.0",
        template: {
          use: "core/card@1",
          props: {
            title: { input: "heading" },
            children: { nodes: [{ use: "core/text@1", props: { label: { value: "Details" } } }] },
          },
        },
      },
      examples: [{ title: "Basic", props: { heading: "Build" } }],
    }),
  ];
  for (let i = custom.length; i < 25; i++) custom.push(component(`custom/view-${pad(i)}@1`));

  return [
    pack("core", core),
    pack("reports", reports, {
      bindings: [
        {
          contractId: "core/table@1",
          implementationId: "reports.table",
          rendererKey: "reports.table",
          version: "2.1.0",
        },
      ],
    }),
    pack("custom", custom),
  ];
}
