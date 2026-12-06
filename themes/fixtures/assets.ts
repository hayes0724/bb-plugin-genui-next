// Test-only: the fixture themes' asset bytes, generated here so their source
// and licence are plain (original work, CC0-1.0; see themes/fixtures/README.md).
// themes/fixtures/assets.test.ts fails when a committed file differs from what
// this produces; `npm run fixture-assets` rewrites them.
//
// Both formats are written byte by byte with no compressor, so the output does
// not depend on the Node or zlib version.

/** Each fixture asset by path relative to themes/fixtures, and the template's still. */
export function fixtureAssets(): Record<string, Uint8Array> {
  return {
    "../theme-default/assets/sample.png": gradientPng(64, 36, [214, 236, 234], [84, 150, 160]),
    "theme-fixture-dawn/assets/dawn.png": gradientPng(64, 36, [250, 236, 214], [236, 168, 120]),
    "theme-fixture-dusk/assets/dusk.png": gradientPng(64, 36, [20, 24, 48], [88, 56, 120]),
    "theme-fixture-dusk/assets/fonts/fixture-block.ttf": blockFont(),
  };
}

// ---- Bytes ----------------------------------------------------------------------

class Writer {
  private readonly bytes: number[] = [];
  u8(value: number) {
    this.bytes.push(value & 0xff);
    return this;
  }
  u16(value: number) {
    return this.u8(value >>> 8).u8(value);
  }
  i16(value: number) {
    return this.u16(value < 0 ? value + 0x10000 : value);
  }
  u32(value: number) {
    return this.u16(value >>> 16).u16(value & 0xffff);
  }
  raw(data: ArrayLike<number>) {
    for (let index = 0; index < data.length; index++) this.u8(data[index]!);
    return this;
  }
  ascii(text: string) {
    return this.raw([...text].map((char) => char.charCodeAt(0)));
  }
  get length() {
    return this.bytes.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

// ---- PNG ------------------------------------------------------------------------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** zlib data in stored (uncompressed) deflate blocks. */
function storedZlib(data: Uint8Array): Uint8Array {
  const out = new Writer().u8(0x78).u8(0x01);
  const BLOCK = 0xffff;
  for (let offset = 0; offset < data.length || offset === 0; offset += BLOCK) {
    const block = data.subarray(offset, offset + BLOCK);
    const last = offset + BLOCK >= data.length;
    out.u8(last ? 1 : 0);
    out.u8(block.length).u8(block.length >>> 8);
    out.u8(~block.length).u8(~block.length >>> 8);
    out.raw(block);
    if (last) break;
  }
  return out.u32(adler32(data)).done();
}

function chunk(out: Writer, type: string, data: Uint8Array): void {
  const body = new Writer().ascii(type).raw(data).done();
  out.u32(data.length).raw(body).u32(crc32(body));
}

type Rgb = readonly [number, number, number];

/** An RGB PNG fading from `top` to `bottom`. */
export function gradientPng(width: number, height: number, top: Rgb, bottom: Rgb): Uint8Array {
  const rows = new Writer();
  for (let y = 0; y < height; y++) {
    rows.u8(0); // filter: none
    const t = height === 1 ? 0 : y / (height - 1);
    const colour = top.map((value, index) => Math.round(value + (bottom[index]! - value) * t));
    for (let x = 0; x < width; x++) rows.raw(colour);
  }
  const out = new Writer().raw([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  chunk(out, "IHDR", new Writer().u32(width).u32(height).u8(8).u8(2).u8(0).u8(0).u8(0).done());
  chunk(out, "IDAT", storedZlib(rows.done()));
  chunk(out, "IEND", new Uint8Array());
  return out.done();
}

// ---- TrueType -------------------------------------------------------------------

export const FONT_FAMILY = "GenUI Fixture Block";
const UNITS_PER_EM = 1000;
const ADVANCE = 600;
const ASCENT = 800;
const DESCENT = 200;
const FIRST_CHAR = 0x20;
const LAST_CHAR = 0x7e;

/** A box glyph's outline: one clockwise contour of four on-curve points. */
function boxGlyph(x0: number, y0: number, x1: number, y1: number): Uint8Array {
  return new Writer()
    .i16(1)
    .i16(x0)
    .i16(y0)
    .i16(x1)
    .i16(y1)
    .u16(3) // endPtsOfContours
    .u16(0) // instructionLength
    .raw([1, 1, 1, 1]) // flags: on curve, 16-bit deltas
    .i16(x0)
    .i16(0)
    .i16(x1 - x0)
    .i16(0)
    .i16(y0)
    .i16(y1 - y0)
    .i16(0)
    .i16(y0 - y1)
    .done();
}

function checksum(data: Uint8Array): number {
  let sum = 0;
  for (let index = 0; index < data.length; index += 4) {
    const word = ((data[index] ?? 0) << 24) | ((data[index + 1] ?? 0) << 16) | ((data[index + 2] ?? 0) << 8) | (data[index + 3] ?? 0);
    sum = (sum + (word >>> 0)) >>> 0;
  }
  return sum;
}

function utf16(text: string): number[] {
  return [...text].flatMap((char) => [char.charCodeAt(0) >>> 8, char.charCodeAt(0) & 0xff]);
}

/**
 * A monospaced TrueType font: .notdef, space, and one solid box per printable
 * ASCII character, each a different height so text set in it is easy to tell
 * from any system font.
 */
export function blockFont(): Uint8Array {
  // Glyphs: 0 .notdef, 1 space, then U+0021..U+007E.
  const glyphs: Uint8Array[] = [boxGlyph(50, 0, 550, 700), new Uint8Array()];
  const bounds: Array<[number, number, number, number] | null> = [[50, 0, 550, 700], null];
  for (let code = FIRST_CHAR + 1; code <= LAST_CHAR; code++) {
    const top = 200 + ((code * 37) % 560);
    glyphs.push(boxGlyph(80, 0, 520, top));
    bounds.push([80, 0, 520, top]);
  }
  const numGlyphs = glyphs.length;
  const boxes = bounds.filter((box): box is [number, number, number, number] => box !== null);
  const xMin = Math.min(...boxes.map((box) => box[0]));
  const yMin = Math.min(...boxes.map((box) => box[1]));
  const xMax = Math.max(...boxes.map((box) => box[2]));
  const yMax = Math.max(...boxes.map((box) => box[3]));

  const glyf = new Writer();
  const loca = new Writer();
  for (const glyph of glyphs) {
    loca.u16(glyf.length / 2);
    glyf.raw(glyph);
  }
  loca.u16(glyf.length / 2);

  const head = new Writer()
    .u32(0x00010000)
    .u32(0x00010000) // fontRevision 1.0
    .u32(0) // checkSumAdjustment, set below
    .u32(0x5f0f3cf5)
    .u16(0x000b)
    .u16(UNITS_PER_EM)
    .u32(0)
    .u32(0) // created
    .u32(0)
    .u32(0) // modified
    .i16(xMin)
    .i16(yMin)
    .i16(xMax)
    .i16(yMax)
    .u16(0) // macStyle
    .u16(8) // lowestRecPPEM
    .i16(2) // fontDirectionHint
    .i16(0) // indexToLocFormat: short
    .i16(0);

  const hhea = new Writer()
    .u32(0x00010000)
    .i16(ASCENT)
    .i16(-DESCENT)
    .i16(0)
    .u16(ADVANCE)
    .i16(xMin) // minLeftSideBearing
    .i16(ADVANCE - xMax) // minRightSideBearing
    .i16(xMax) // xMaxExtent
    .i16(1)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .i16(0)
    .u16(numGlyphs);

  const hmtx = new Writer();
  for (const box of bounds) hmtx.u16(ADVANCE).i16(box?.[0] ?? 0);

  const maxp = new Writer().u32(0x00010000).u16(numGlyphs).u16(4).u16(1).u16(0).u16(0).u16(2);
  for (let index = 0; index < 8; index++) maxp.u16(0);

  const os2 = new Writer()
    .u16(4)
    .i16(ADVANCE) // xAvgCharWidth
    .u16(400)
    .u16(5)
    .u16(0) // fsType: installable
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(75)
    .i16(650)
    .i16(600)
    .i16(0)
    .i16(350)
    .i16(50) // yStrikeoutSize
    .i16(300)
    .i16(0) // sFamilyClass
    .raw([2, 0, 5, 9, 0, 0, 0, 0, 0, 0]) // panose: monospaced
    .u32(1)
    .u32(0)
    .u32(0)
    .u32(0) // Basic Latin
    .ascii("NONE")
    .u16(0x0040) // REGULAR
    .u16(FIRST_CHAR)
    .u16(LAST_CHAR)
    .i16(ASCENT)
    .i16(-DESCENT)
    .i16(0)
    .u16(ASCENT)
    .u16(DESCENT)
    .u32(1)
    .u32(0) // Latin 1
    .i16(500)
    .i16(700)
    .u16(0)
    .u16(0x20)
    .u16(1);

  // cmap: one format 4 subtable, U+0020..U+007E → glyphs 1.., for Unicode and Windows.
  const segments = [
    { start: FIRST_CHAR, end: LAST_CHAR, delta: (1 - FIRST_CHAR + 0x10000) % 0x10000 },
    { start: 0xffff, end: 0xffff, delta: 1 },
  ];
  const format4 = new Writer();
  const segCount = segments.length;
  const searchRange = 2 * 2 ** Math.floor(Math.log2(segCount));
  format4
    .u16(4)
    .u16(16 + segCount * 8)
    .u16(0)
    .u16(segCount * 2)
    .u16(searchRange)
    .u16(Math.log2(searchRange / 2))
    .u16(segCount * 2 - searchRange);
  for (const segment of segments) format4.u16(segment.end);
  format4.u16(0);
  for (const segment of segments) format4.u16(segment.start);
  for (const segment of segments) format4.u16(segment.delta);
  for (const _ of segments) format4.u16(0);
  const subtable = format4.done();
  const cmap = new Writer().u16(0).u16(2).u16(0).u16(3).u32(20).u16(3).u16(1).u32(20).raw(subtable);

  const names: Array<[number, string]> = [
    [0, "Original work for the GenUI Next test fixtures, dedicated to the public domain."],
    [1, FONT_FAMILY],
    [2, "Regular"],
    [3, "GenUI Fixture Block Regular 1.000"],
    [4, `${FONT_FAMILY} Regular`],
    [5, "Version 1.000"],
    [6, "GenUIFixtureBlock-Regular"],
    [13, "CC0-1.0: no rights reserved."],
    [14, "https://creativecommons.org/publicdomain/zero/1.0/"],
  ];
  const strings = new Writer();
  const name = new Writer().u16(0).u16(names.length).u16(6 + names.length * 12);
  const encoded = names.map(([id, text]) => [id, utf16(text)] as const);
  for (const [id, bytes] of encoded) {
    name.u16(3).u16(1).u16(0x409).u16(id).u16(bytes.length).u16(strings.length);
    strings.raw(bytes);
  }
  name.raw(strings.done());

  const post = new Writer().u32(0x00030000).u32(0).i16(-100).i16(50).u32(1).u32(0).u32(0).u32(0).u32(0);

  const tables: Array<[string, Uint8Array]> = [
    ["OS/2", os2.done()],
    ["cmap", cmap.done()],
    ["glyf", glyf.done()],
    ["head", head.done()],
    ["hhea", hhea.done()],
    ["hmtx", hmtx.done()],
    ["loca", loca.done()],
    ["maxp", maxp.done()],
    ["name", name.done()],
    ["post", post.done()],
  ];
  const numTables = tables.length;
  const tableSearch = 16 * 2 ** Math.floor(Math.log2(numTables));
  const font = new Writer()
    .u32(0x00010000)
    .u16(numTables)
    .u16(tableSearch)
    .u16(Math.log2(tableSearch / 16))
    .u16(numTables * 16 - tableSearch);
  let offset = 12 + numTables * 16;
  const layout = tables.map(([tag, data]) => {
    const entry = { tag, data, offset };
    offset += Math.ceil(data.length / 4) * 4;
    return entry;
  });
  for (const { tag, data, offset: at } of layout) font.ascii(tag).u32(checksum(data)).u32(at).u32(data.length);
  for (const { data } of layout) {
    font.raw(data);
    for (let pad = data.length; pad % 4 !== 0; pad++) font.u8(0);
  }
  const bytes = font.done();
  const headAt = layout.find((entry) => entry.tag === "head")!.offset;
  const adjustment = (0xb1b0afba - checksum(bytes) + 0x100000000) % 0x100000000;
  new DataView(bytes.buffer).setUint32(headAt + 8, adjustment);
  return bytes;
}
