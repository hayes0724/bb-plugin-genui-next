// Packs and descriptors of an exact JSON size, for the byte-limit boundaries.
// Not part of any bundle.
import { canonicalJson, jsonBytes } from "./pack";
import { descriptorSchema, packSchema, type DescriptorInput, type PackInput } from "./schema";
import { component, pack } from "./test-fixtures";

/** The size a descriptor has once validated: defaults filled, as stored. */
export const descriptorBytes = (d: DescriptorInput) => jsonBytes(canonicalJson(descriptorSchema.parse(d)));
export const packBytes = (p: PackInput) => jsonBytes(canonicalJson(packSchema.parse(p)));

const DESCRIPTION = "d".repeat(200);

/** An optional object prop with sixteen described string fields: a large, valid padding unit. */
function paddingProp(i: number): NonNullable<DescriptorInput["props"]>[number] {
  return {
    name: `pad${i}`,
    type: {
      type: "object",
      fields: Array.from({ length: 16 }, (_, k) => ({
        name: `f${k}`,
        type: { type: "string", maxLength: 10 },
        optional: true,
        description: DESCRIPTION,
      })),
    },
    optional: true,
    description: DESCRIPTION,
  };
}

/** The example text that fills each of the four examples (each stays under the example byte limit). */
const EXAMPLE_ROOM = 3_900;

/**
 * A native descriptor whose validated JSON is exactly `bytes` long. It pads
 * with optional object props, then fills four examples' `label` text.
 */
export function sizedDescriptor(id: string, bytes: number): DescriptorInput {
  const build = (pads: number, text: number[]): DescriptorInput =>
    component(id, {
      props: [
        { name: "label", type: { type: "string", maxLength: 10_000 }, optional: false },
        ...Array.from({ length: pads }, (_, i) => paddingProp(i)),
      ],
      examples: text.map((n, k) => ({ title: `Example ${k}`, props: { label: "x".repeat(n) } })),
    });
  let pads = 0;
  while (pads < 15 && descriptorBytes(build(pads + 1, [0, 0, 0, 0])) <= bytes) pads++;
  let need = bytes - descriptorBytes(build(pads, [0, 0, 0, 0]));
  if (need < 0 || need > 4 * EXAMPLE_ROOM) throw new Error(`cannot size a descriptor to ${bytes} bytes`);
  const text = [0, 0, 0, 0].map(() => {
    const n = Math.min(need, EXAMPLE_ROOM);
    need -= n;
    return n;
  });
  const out = build(pads, text);
  if (descriptorBytes(out) !== bytes) throw new Error(`sized descriptor is ${descriptorBytes(out)}, not ${bytes}`);
  return out;
}

/**
 * A pack whose validated JSON is exactly `bytes` long, made of descriptors of
 * at most `perDescriptor` bytes each.
 */
export function sizedPack(id: string, bytes: number, perDescriptor = 60_000): PackInput {
  const full = Math.floor((bytes - 20_000) / perDescriptor);
  const head = Array.from({ length: full }, (_, i) => sizedDescriptor(`${id}/view-${i}@1`, perDescriptor));
  const build = (last: number) => pack(id, [...head, sizedDescriptor(`${id}/last@1`, last)]);
  const guess = 20_000;
  const last = guess + (bytes - packBytes(build(guess)));
  const out = build(last);
  if (packBytes(out) !== bytes) throw new Error(`sized pack is ${packBytes(out)}, not ${bytes}`);
  return out;
}
