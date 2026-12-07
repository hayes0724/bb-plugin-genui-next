// `theme schema`: the settings a preset may carry, from the same registry the
// vendored contract is generated from (features/contract/contract.ts). JSON is
// the inventory and the author's JSON Schema; the text lists each setting with
// its allowed values and default. Server only by use.
import { PRESET_VERSION, presetJsonSchema, settingsInventory, type InventoryLeaf, type InventorySectionPath } from "../contract/contract";
import { presetContract } from "../settings";

export function themeSchema() {
  const { groups, assets, sections } = presetContract;
  return { version: PRESET_VERSION, settings: settingsInventory(groups, assets, sections), presetSchema: presetJsonSchema(groups, assets, sections) };
}

const shown = (value: unknown) => (value === undefined ? "none" : JSON.stringify(value));

function allowed(leaf: InventoryLeaf): string {
  if (leaf.kind === "boolean") return "true or false";
  if (leaf.choices !== undefined) return leaf.choices.map((choice) => String(choice.value)).join(", ");
  if (leaf.min !== undefined && leaf.max !== undefined) return `${leaf.min} to ${leaf.max}`;
  return "a font family name, or null for BB's stack";
}

/** One line per setting, grouped by owner, then the declared assets and the preset sections. */
export function describeSchema(schema: ReturnType<typeof themeSchema>): string {
  const lines = [`Preset version ${schema.version}. Omitted settings inherit; \`bb genui-next theme schema --json\` gives the JSON Schema.`];
  let owner: string | null = null;
  for (const leaf of schema.settings.leaves) {
    if (leaf.owner !== owner) {
      owner = leaf.owner;
      lines.push("", `${owner}:`);
    }
    lines.push(`  ${leaf.path}: ${allowed(leaf)} (default ${shown(leaf.default)}). ${leaf.label}`);
  }
  const sections: readonly InventorySectionPath[] = schema.settings.sections ?? [];
  if (sections.length > 0) {
    lines.push("", "Sections:");
    for (const path of sections) lines.push(`  ${path.path}: ${path.title}, ${path.kind}${path.family ? ", one per id" : ""}${path.default === undefined ? "" : ` (default ${shown(path.default)})`}`);
  }
  if (schema.settings.assets.length > 0) {
    lines.push("", "Assets:");
    for (const asset of schema.settings.assets) lines.push(`  ${asset.key} (${asset.owner}): ${asset.title}`);
  }
  return lines.join("\n");
}
