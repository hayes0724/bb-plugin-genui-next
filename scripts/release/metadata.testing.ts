// Test-only: minimal binaries with text in the places a format keeps it, and
// address-like bytes in the places it keeps payload, for rule 3's rows.
// Structures are only as complete as metadata.ts needs: checksums and CRCs are
// zero, and image and glyph data are opaque bytes.
import { brotliCompressSync, deflateSync } from "node:zlib";

const u16 = (n: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const latin1 = (text: string) => Buffer.from(text, "latin1");
const NUL = Buffer.from([0]);

// ---- PNG ----------------------------------------------------------------------

export type Chunk = readonly [type: string, data: Buffer];

export function png(chunks: readonly Chunk[]): Buffer {
  const parts: Buffer[] = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  for (const [type, data] of [["IHDR", Buffer.alloc(13)] as Chunk, ...chunks, ["IEND", Buffer.alloc(0)] as Chunk]) {
    parts.push(u32(data.length), latin1(type), data, Buffer.alloc(4));
  }
  return Buffer.concat(parts);
}
export const tEXt = (keyword: string, text: string): Chunk => ["tEXt", Buffer.concat([latin1(keyword), NUL, latin1(text)])];
export const zTXt = (keyword: string, text: string): Chunk => ["zTXt", Buffer.concat([latin1(keyword), NUL, NUL, deflateSync(latin1(text))])];
export const iTXt = (keyword: string, text: string, compressed: boolean): Chunk => [
  "iTXt",
  Buffer.concat([latin1(keyword), NUL, Buffer.from([compressed ? 1 : 0, 0]), latin1("en"), NUL, NUL, compressed ? deflateSync(Buffer.from(text)) : Buffer.from(text)]),
];
export const idat = (bytes: Buffer): Chunk => ["IDAT", bytes];

// ---- Exif (TIFF) -----------------------------------------------------------------

/** A little-endian TIFF with one ASCII Artist entry in IFD0. */
export function tiffArtist(artist: string): Buffer {
  const value = Buffer.concat([latin1(artist), NUL]);
  const entry = Buffer.alloc(12);
  entry.writeUInt16LE(0x013b, 0); // Artist
  entry.writeUInt16LE(2, 2); // ASCII
  entry.writeUInt32LE(value.length, 4);
  entry.writeUInt32LE(8 + 2 + 12 + 4, 8);
  const header = Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0]);
  return Buffer.concat([header, Buffer.from([1, 0]), entry, Buffer.alloc(4), value]);
}

// ---- JPEG ---------------------------------------------------------------------

export type Segment = readonly [marker: number, data: Buffer];

/** SOI, the segments, one SOS whose entropy-coded data is `scan`, EOI. */
export function jpeg(segments: readonly Segment[], scan: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  for (const [marker, data] of segments) parts.push(Buffer.from([0xff, marker]), u16(data.length + 2), data);
  parts.push(Buffer.from([0xff, 0xda]), u16(8), Buffer.from([1, 1, 0, 0, 63, 0]), scan, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}
export const com = (text: string): Segment => [0xfe, latin1(text)];
export const exifApp1 = (artist: string): Segment => [0xe1, Buffer.concat([latin1("Exif\0\0"), tiffArtist(artist)])];
export const xmpApp1 = (creator: string): Segment => [0xe1, Buffer.concat([latin1("http://ns.adobe.com/xap/1.0/\0"), Buffer.from(xmpPacket(creator))])];
/** Photoshop's APP13 with one IPTC By-line (2:80). */
export function iptcApp13(byline: string): Segment {
  const dataset = Buffer.concat([Buffer.from([0x1c, 2, 80]), u16(byline.length), latin1(byline)]);
  const padded = dataset.length % 2 === 0 ? dataset : Buffer.concat([dataset, NUL]);
  return [0xed, Buffer.concat([latin1("Photoshop 3.0\0"), latin1("8BIM"), u16(0x0404), Buffer.from([0, 0]), u32(dataset.length), padded])];
}

export const xmpPacket = (creator: string) =>
  `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><dc:creator>${creator}</dc:creator></x:xmpmeta><?xpacket end="w"?>`;

// ---- ISO BMFF (MP4) -----------------------------------------------------------

export const box = (type: string, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(body.length + 8), latin1(type), body]);
};
export const ftyp = () => box("ftyp", latin1("isom"), u32(512), latin1("isomiso2avc1mp41"));
/** A QuickTime user-data comment: ©cmt with its length and language before the text. */
export const udtaComment = (text: string) => box("udta", box("©cmt", u16(text.length), u16(0x55c4), latin1(text)));
const XMP_UUID = Buffer.from("be7acfcb97a942e89c71999491e3afac", "hex");
export const xmpUuid = (creator: string) => box("uuid", XMP_UUID, Buffer.from(xmpPacket(creator)));

// ---- Fonts --------------------------------------------------------------------

/** A name table with one copyright record per platform: 3 (UTF-16BE) or 1 (Mac, one byte a character). */
export function nameTable(records: ReadonlyArray<{ platform: 1 | 3; text: string }>): Buffer {
  const strings = records.map(({ platform, text }) => (platform === 3 ? Buffer.from(text, "utf16le").swap16() : latin1(text)));
  const head = Buffer.concat([u16(0), u16(records.length), u16(6 + 12 * records.length)]);
  let offset = 0;
  const rows = records.map(({ platform }, i) => {
    const row = Buffer.concat([u16(platform), u16(platform === 3 ? 1 : 0), u16(platform === 3 ? 0x409 : 0), u16(0), u16(strings[i]!.length), u16(offset)]);
    offset += strings[i]!.length;
    return row;
  });
  return Buffer.concat([head, ...rows, ...strings]);
}

export type Tables = ReadonlyArray<readonly [tag: string, data: Buffer]>;

export function sfnt(tables: Tables): Buffer {
  const dir = 12 + 16 * tables.length;
  let offset = dir;
  const records: Buffer[] = [];
  for (const [tag, data] of tables) {
    records.push(Buffer.concat([latin1(tag), u32(0), u32(offset), u32(data.length)]));
    offset += data.length;
  }
  return Buffer.concat([u32(0x00010000), u16(tables.length), Buffer.alloc(6), ...records, ...tables.map(([, data]) => data)]);
}

/** WOFF 1: each table zlib-compressed, and an optional compressed metadata block. */
export function woff(tables: Tables, metadata?: string): Buffer {
  const compressed = tables.map(([tag, data]) => [tag, data, deflateSync(data)] as const);
  let offset = 44 + 20 * tables.length;
  const records: Buffer[] = [];
  for (const [tag, data, packed] of compressed) {
    records.push(Buffer.concat([latin1(tag), u32(offset), u32(packed.length), u32(data.length), u32(0)]));
    offset += packed.length;
  }
  const meta = metadata === undefined ? Buffer.alloc(0) : deflateSync(Buffer.from(metadata));
  const header = Buffer.concat([
    latin1("wOFF"), u32(0x00010000), u32(offset + meta.length), u16(tables.length), u16(0), u32(0), u16(1), u16(0),
    u32(meta.length === 0 ? 0 : offset), u32(meta.length), u32(metadata === undefined ? 0 : Buffer.byteLength(metadata)), u32(0), u32(0),
  ]);
  return Buffer.concat([header, ...records, ...compressed.map(([, , packed]) => packed), meta]);
}

const WOFF2_TAGS = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca"];
const base128 = (n: number) => {
  const bytes = [n & 0x7f];
  for (let rest = n >>> 7; rest > 0; rest >>>= 7) bytes.unshift((rest & 0x7f) | 0x80);
  return Buffer.from(bytes);
};

/** WOFF 2: one Brotli stream; known tags by index, others written out; glyf and loca with the null transform (3). */
export function woff2(tables: Tables, metadata?: string): Buffer {
  const records = tables.map(([tag, data]) => {
    const index = WOFF2_TAGS.indexOf(tag);
    const transform = tag === "glyf" || tag === "loca" ? 3 : 0;
    return Buffer.concat([Buffer.from([(index === -1 ? 63 : index) | (transform << 6)]), index === -1 ? latin1(tag) : Buffer.alloc(0), base128(data.length)]);
  });
  const stream = brotliCompressSync(Buffer.concat(tables.map(([, data]) => data)));
  const dirEnd = 48 + records.reduce((sum, r) => sum + r.length, 0);
  const meta = metadata === undefined ? Buffer.alloc(0) : brotliCompressSync(Buffer.from(metadata));
  const metaOffset = dirEnd + stream.length;
  const header = Buffer.concat([
    latin1("wOF2"), u32(0x00010000), u32(metaOffset + meta.length), u16(tables.length), u16(0), u32(0), u32(stream.length), u16(1), u16(0),
    u32(meta.length === 0 ? 0 : metaOffset), u32(meta.length), u32(metadata === undefined ? 0 : Buffer.byteLength(metadata)), u32(0), u32(0),
  ]);
  return Buffer.concat([header, ...records, stream, meta]);
}
