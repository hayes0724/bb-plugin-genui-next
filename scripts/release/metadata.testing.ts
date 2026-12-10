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

export interface TiffEntry {
  readonly tag: number;
  /** 1 BYTE, 2 ASCII, 4 LONG or 7 UNDEFINED: one byte a unit but LONG. */
  readonly type: 1 | 2 | 4 | 7;
  readonly value: Buffer;
}

/**
 * A little-endian TIFF: IFD0, then the Exif and GPS sub-IFDs it points to,
 * then IFD1 as IFD0's next IFD. Values over four bytes follow their IFD.
 */
export function tiff(ifd0: readonly TiffEntry[], more: { exif?: readonly TiffEntry[]; gps?: readonly TiffEntry[]; ifd1?: readonly TiffEntry[] } = {}): Buffer {
  const pointer = (tag: number): TiffEntry => ({ tag, type: 4, value: Buffer.alloc(4) });
  const first = [...ifd0, ...(more.exif ? [pointer(0x8769)] : []), ...(more.gps ? [pointer(0x8825)] : [])];
  const ifds = [first, more.exif, more.gps, more.ifd1].filter((ifd): ifd is readonly TiffEntry[] => ifd !== undefined);
  const outside = (value: Buffer) => (value.length > 4 ? value.length + (value.length % 2) : 0);
  const sizes = ifds.map((ifd) => 2 + 12 * ifd.length + 4 + ifd.reduce((sum, e) => sum + outside(e.value), 0));
  const offsets = sizes.map((_, i) => 8 + sizes.slice(0, i).reduce((a, b) => a + b, 0));
  const at = (ifd: readonly TiffEntry[] | undefined) => (ifd === undefined ? 0 : offsets[ifds.indexOf(ifd)]!);
  const parts: Buffer[] = [Buffer.from([0x49, 0x49, 42, 0, 8, 0, 0, 0])];
  ifds.forEach((ifd, i) => {
    const head = Buffer.alloc(2 + 12 * ifd.length + 4);
    head.writeUInt16LE(ifd.length, 0);
    let value = offsets[i]! + head.length;
    const values: Buffer[] = [];
    ifd.forEach((entry, j) => {
      const e = 2 + 12 * j;
      const data = entry.tag === 0x8769 ? le32(at(more.exif)) : entry.tag === 0x8825 && entry.type === 4 ? le32(at(more.gps)) : entry.value;
      head.writeUInt16LE(entry.tag, e);
      head.writeUInt16LE(entry.type, e + 2);
      head.writeUInt32LE(entry.type === 4 ? data.length / 4 : data.length, e + 4);
      if (data.length <= 4) data.copy(head, e + 8);
      else {
        head.writeUInt32LE(value, e + 8);
        values.push(data.length % 2 === 0 ? data : Buffer.concat([data, NUL]));
        value += outside(data);
      }
    });
    head.writeUInt32LE(i === 0 ? at(more.ifd1) : 0, 2 + 12 * ifd.length);
    parts.push(head, ...values);
  });
  return Buffer.concat(parts);
}
const le32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/** A TIFF with one ASCII Artist entry in IFD0. */
export const tiffArtist = (artist: string) => tiff([{ tag: 0x013b, type: 2, value: Buffer.concat([latin1(artist), NUL]) }]);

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
/** One chunk of extended XMP: the extension namespace, a 32-character GUID, the full length and this chunk's offset. */
export const xmpExtensionApp1 = (chunk: string): Segment => [
  0xe1,
  Buffer.concat([latin1("http://ns.adobe.com/xmp/extension/\0"), latin1("0".repeat(32)), u32(Buffer.byteLength(chunk)), u32(0), Buffer.from(chunk)]),
];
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

/**
 * WOFF 2: one Brotli stream; known tags by index, others written out. glyf
 * and loca take the null transformation (version 3), unless `transformedGlyf`:
 * then glyf is version 0, its data stands for the transformed table, and its
 * original length is written as larger, as a real transformation's is.
 */
export function woff2(tables: Tables, metadata?: string, transformedGlyf = false): Buffer {
  const records = tables.map(([tag, data]) => {
    const index = WOFF2_TAGS.indexOf(tag);
    const transformed = transformedGlyf && tag === "glyf";
    const transformVersion = tag === "glyf" || tag === "loca" ? (transformed ? 0 : 3) : 0;
    const lengths = transformed ? [base128(data.length + 1000), base128(data.length)] : [base128(data.length)];
    return Buffer.concat([Buffer.from([(index === -1 ? 63 : index) | (transformVersion << 6)]), index === -1 ? latin1(tag) : Buffer.alloc(0), ...lengths]);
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
