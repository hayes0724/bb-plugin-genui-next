// The fixture themes' asset bytes are exactly what themes/fixtures/assets.ts
// generates, and each is a well-formed file of its type. With
// GNX_WRITE_FIXTURES=1 (`npm run fixture-assets`) the files are rewritten.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { sniffMedia } from "../../features/background/media";
import { FONT_FAMILY, fixtureAssets } from "./assets";

const here = dirname(fileURLToPath(import.meta.url));
const assets = fixtureAssets();

if (process.env.GNX_WRITE_FIXTURES === "1") {
  for (const [path, bytes] of Object.entries(assets)) {
    mkdirSync(dirname(join(here, path)), { recursive: true });
    writeFileSync(join(here, path), bytes);
  }
}

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const ascii = (bytes: Uint8Array, at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));

describe("the fixture asset files", () => {
  it.each(Object.keys(assets))("%s matches its generator", (path) => {
    expect(Buffer.from(readFileSync(join(here, path))).equals(Buffer.from(assets[path]!))).toBe(true);
  });

  it("are generated the same way every time", () => {
    const again = fixtureAssets();
    for (const [path, bytes] of Object.entries(assets)) expect(Buffer.from(again[path]!).equals(Buffer.from(bytes)), path).toBe(true);
  });
});

describe("the fixture stills", () => {
  const pngs = Object.entries(assets).filter(([path]) => path.endsWith(".png"));

  it.each(pngs)("%s is a PNG the background library accepts", (_, bytes) => {
    expect(sniffMedia(bytes)).toMatchObject({ mime: "image/png", kind: "image" });
    expect(bytes.length).toBeLessThan(64 * 1024);
  });

  it.each(pngs)("%s has valid chunks and a full image", (_, bytes) => {
    const data = view(bytes);
    const chunks: Array<{ type: string; body: Uint8Array }> = [];
    for (let at = 8; at < bytes.length; ) {
      const length = data.getUint32(at);
      const type = ascii(bytes, at + 4, 4);
      chunks.push({ type, body: bytes.subarray(at + 8, at + 8 + length) });
      at += 12 + length;
    }
    expect(chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    const ihdr = view(chunks[0]!.body);
    const [width, height] = [ihdr.getUint32(0), ihdr.getUint32(4)];
    expect([width, height, chunks[0]!.body[8], chunks[0]!.body[9]]).toEqual([64, 36, 8, 2]);
    expect(inflateSync(chunks[1]!.body).length).toBe(height * (1 + width * 3));
  });

  it("are two different pictures", () => {
    expect(Buffer.from(pngs[0]![1]).equals(Buffer.from(pngs[1]![1]))).toBe(false);
  });
});

describe("the fixture font", () => {
  const font = assets["theme-fixture-dusk/assets/fonts/fixture-block.ttf"]!;
  const data = view(font);
  const tables = new Map(
    Array.from({ length: data.getUint16(4) }, (_, index) => {
      const at = 12 + index * 16;
      return [ascii(font, at, 4), { checksum: data.getUint32(at + 4), offset: data.getUint32(at + 8), length: data.getUint32(at + 12) }] as const;
    }),
  );
  const sum = (from: number, length: number) => {
    let total = 0;
    for (let at = from; at < from + length; at += 4) {
      const word = [0, 1, 2, 3].reduce((value, byte) => value * 256 + (at + byte < from + length ? font[at + byte]! : 0), 0);
      total = (total + word) % 0x100000000;
    }
    return total;
  };

  it("is a small TrueType file", () => {
    expect(data.getUint32(0)).toBe(0x00010000);
    expect(font.length).toBeLessThan(8 * 1024 * 1024);
    expect([...tables.keys()]).toEqual(["OS/2", "cmap", "glyf", "head", "hhea", "hmtx", "loca", "maxp", "name", "post"]);
  });

  it("has a correct checksum for every table and for the whole file", () => {
    for (const [tag, table] of tables) {
      if (tag === "head") continue; // computed with checkSumAdjustment as zero
      expect(sum(table.offset, table.length), tag).toBe(table.checksum);
    }
    expect(sum(0, font.length)).toBe(0xb1b0afba);
  });

  it("maps printable ASCII to its glyphs and names its family", () => {
    const maxp = tables.get("maxp")!;
    expect(data.getUint16(maxp.offset + 4)).toBe(96);
    const cmap = tables.get("cmap")!;
    const subtable = cmap.offset + data.getUint32(cmap.offset + 8);
    expect(data.getUint16(subtable)).toBe(4);
    const segCount = data.getUint16(subtable + 6) / 2;
    const ends = subtable + 14;
    const starts = ends + segCount * 2 + 2;
    const deltas = starts + segCount * 2;
    const glyphFor = (code: number) => {
      for (let index = 0; index < segCount; index++) {
        if (code <= data.getUint16(ends + index * 2) && code >= data.getUint16(starts + index * 2)) {
          return (code + data.getUint16(deltas + index * 2)) % 0x10000;
        }
      }
      return 0;
    };
    expect([" ", "!", "A", "~"].map((char) => glyphFor(char.charCodeAt(0)))).toEqual([1, 2, 34, 95]);
    expect(glyphFor(0xe9)).toBe(0);

    const name = tables.get("name")!;
    const count = data.getUint16(name.offset + 2);
    const strings = name.offset + data.getUint16(name.offset + 4);
    const records = Array.from({ length: count }, (_, index) => {
      const at = name.offset + 6 + index * 12;
      const bytes = font.subarray(strings + data.getUint16(at + 10), strings + data.getUint16(at + 10) + data.getUint16(at + 8));
      const text = Array.from({ length: bytes.length / 2 }, (_, i) => String.fromCharCode(bytes[i * 2]! * 256 + bytes[i * 2 + 1]!)).join("");
      return [data.getUint16(at + 6), text] as const;
    });
    expect(Object.fromEntries(records)).toMatchObject({ 1: FONT_FAMILY, 2: "Regular", 13: "CC0-1.0: no rights reserved." });
  });
});
