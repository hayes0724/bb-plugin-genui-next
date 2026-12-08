// What rule 3's e-mail sweep reads in a binary: the places a format keeps
// text, never its compressed payload. Pixel data, video frames and glyph
// outlines are random bytes to a text scan, and some of them read as an
// address. Only these are read:
//
//   PNG       tEXt, zTXt and iTXt (inflated when compressed), eXIf
//   JPEG      COM, Exif ASCII and Windows XP tags, IPTC in Photoshop's APP13,
//             XMP; nothing from the first scan on
//   ISO BMFF  (MP4, MOV, M4A, HEIF) every box under udta or meta, and XMP
//             uuid boxes; never mdat
//   fonts     the name table of TTF/OTF, WOFF (inflated) and WOFF2 (Brotli),
//             and WOFF and WOFF2 extended metadata
//
// A text file that is not UTF-8 is read whole: UTF-16 with a byte-order
// mark, or latin-1 (no NUL, and nearly every byte printable or whitespace).
//
// Any binary, known or not, also has its XMP packets read. An unknown format
// gives only those, and says so. A structure that stops making sense keeps
// what was read before it, and says where it stopped. Rule 2's deny patterns
// still read every byte of every file (policy.ts views).
import { brotliDecompressSync, inflateSync } from "node:zlib";

export interface Metadata {
  /** "PNG", "JPEG", "ISO BMFF", "font", "UTF-16 text", "latin-1 text", or null for a format not read here. */
  readonly format: string | null;
  readonly texts: string[];
  /** Why reading stopped before the end, when it did. */
  readonly stopped?: string;
}

/** Decompressed metadata past this is not read: a font file is at most 8 MiB. */
const MAX_INFLATED = 64 * 1024 * 1024;

export function binaryMetadata(bytes: Buffer): Metadata {
  const texts: string[] = [];
  const format = formatOf(bytes);
  let stopped: string | undefined;
  try {
    if (format === "PNG") readPng(bytes, texts);
    else if (format === "JPEG") readJpeg(bytes, texts);
    else if (format === "ISO BMFF") readBoxes(bytes, 0, bytes.length, texts, 0);
    else if (format === "font") readFont(bytes, texts);
    else if (format === "UTF-16 text") texts.push(utf16Text(bytes));
    else if (format === "latin-1 text") texts.push(bytes.toString("latin1"));
  } catch (error) {
    stopped = (error as Error).message;
  }
  texts.push(...xmpPackets(bytes));
  return stopped === undefined ? { format, texts } : { format, texts, stopped };
}

const ascii = (bytes: Buffer, at: number, length: number) => bytes.toString("latin1", at, at + length);

function formatOf(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a) return "PNG";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "JPEG";
  if (bytes.length >= 8 && ["ftyp", "moov", "mdat", "free", "skip", "wide", "pnot"].includes(ascii(bytes, 4, 4))) return "ISO BMFF";
  if (bytes.length >= 4 && ["\u0000\u0001\u0000\u0000", "OTTO", "true", "wOFF", "wOF2"].includes(ascii(bytes, 0, 4))) return "font";
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) return "UTF-16 text";
  if (isLatin1Text(bytes)) return "latin-1 text";
  return null;
}

/** No NUL, and at least 95% of bytes printable or whitespace in latin-1: compressed data has NULs and control bytes throughout. */
function isLatin1Text(bytes: Buffer): boolean {
  if (bytes.length === 0 || bytes.includes(0)) return false;
  let printable = 0;
  for (const byte of bytes) if (byte === 0x09 || byte === 0x0a || byte === 0x0d || (byte >= 0x20 && byte <= 0x7e) || byte >= 0xa0) printable++;
  return printable >= bytes.length * 0.95;
}

/** UTF-16 after its byte-order mark, in the order the mark gives. */
function utf16Text(bytes: Buffer): string {
  const body = Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2)));
  return (bytes[0] === 0xfe ? body.swap16() : body).toString("utf16le");
}

/** A bounds-checked slice: a length past the end is a malformed structure, not a short read. */
function slice(bytes: Buffer, at: number, length: number, what: string): Buffer {
  if (at < 0 || length < 0 || at + length > bytes.length) throw new Error(`${what} runs past the end of the file`);
  return bytes.subarray(at, at + length);
}

const inflate = (bytes: Buffer) => inflateSync(bytes, { maxOutputLength: MAX_INFLATED });

// ---- XMP --------------------------------------------------------------------------

const XMP = /<\?xpacket begin=[\s\S]*?<\?xpacket end[^>]*>|<x:xmpmeta[\s\S]*?<\/x:xmpmeta>/g;

/** XMP packets are uncompressed UTF-8 wherever a format embeds them. */
function xmpPackets(bytes: Buffer): string[] {
  const text = bytes.toString("latin1");
  return [...text.matchAll(XMP)].map((m) => bytes.toString("utf8", m.index, m.index + m[0].length));
}

// ---- PNG --------------------------------------------------------------------------

function readPng(bytes: Buffer, texts: string[]): void {
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    const type = ascii(bytes, at + 4, 4);
    const data = slice(bytes, at + 8, length, `the ${type} chunk`);
    at += 12 + length;
    if (type === "IEND") return;
    const keywordEnd = data.indexOf(0);
    if (type === "tEXt" && keywordEnd !== -1) texts.push(ascii(data, 0, keywordEnd), data.toString("latin1", keywordEnd + 1));
    else if (type === "zTXt" && keywordEnd !== -1) texts.push(ascii(data, 0, keywordEnd), inflate(data.subarray(keywordEnd + 2)).toString("latin1"));
    else if (type === "iTXt" && keywordEnd !== -1) {
      const compressed = data[keywordEnd + 1] === 1;
      const language = data.indexOf(0, keywordEnd + 3);
      const translated = language === -1 ? -1 : data.indexOf(0, language + 1);
      if (translated === -1) throw new Error("an iTXt chunk has no text");
      const body = data.subarray(translated + 1);
      texts.push(ascii(data, 0, keywordEnd), data.toString("utf8", keywordEnd + 3, translated), (compressed ? inflate(body) : body).toString("utf8"));
    } else if (type === "eXIf") readTiff(data, texts);
  }
}

// ---- Exif (TIFF) --------------------------------------------------------------------

/** Tags whose value is text in a type other than ASCII: Windows XP's (UTF-16LE bytes) and UserComment. */
const XP_TAGS = new Set([0x9c9b, 0x9c9c, 0x9c9d, 0x9c9e, 0x9c9f]);
const USER_COMMENT = 0x9286;
/** Sub-IFDs that hold more tags: Exif and GPS. IFD0's next IFD (IFD1, the thumbnail's) is read for its tags too. */
const SUB_IFDS = new Set([0x8769, 0x8825]);
const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

function readTiff(tiff: Buffer, texts: string[]): void {
  const little = ascii(tiff, 0, 2) === "II";
  if (!little && ascii(tiff, 0, 2) !== "MM") throw new Error("the Exif data has no byte order");
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
  const utf16 = (data: Buffer) => (little ? data : Buffer.from(data).swap16()).toString("utf16le");
  const pending = [u32(4)];
  const seen = new Set<number>();
  while (pending.length > 0) {
    const ifd = pending.shift()!;
    if (ifd === 0 || seen.has(ifd)) continue;
    seen.add(ifd);
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
      const entry = ifd + 2 + 12 * i;
      const [tag, type, n] = [u16(entry), u16(entry + 2), u32(entry + 4)];
      if (SUB_IFDS.has(tag)) {
        pending.push(u32(entry + 8));
        continue;
      }
      const size = (TYPE_SIZE[type] ?? 0) * n;
      if (size === 0 || !(type === 2 || (type === 1 && XP_TAGS.has(tag)) || (type === 7 && tag === USER_COMMENT))) continue;
      const value = size <= 4 ? slice(tiff, entry + 8, size, "an Exif value") : slice(tiff, u32(entry + 8), size, "an Exif value");
      if (type === 2) texts.push(value.toString("latin1"));
      else if (type === 1) texts.push(value.subarray(0, value.length - (value.length % 2)).toString("utf16le"));
      else {
        const text = value.subarray(8);
        texts.push(ascii(value, 0, 8).startsWith("UNICODE") ? utf16(text.subarray(0, text.length - (text.length % 2))) : text.toString("latin1"));
      }
    }
    pending.push(u32(ifd + 2 + 12 * count));
  }
}

// ---- JPEG -------------------------------------------------------------------------

const EXIF = "Exif\u0000\u0000";
const XMP_NS = "http://ns.adobe.com/xap/1.0/\u0000";
const XMP_EXTENSION = "http://ns.adobe.com/xmp/extension/\u0000";
const PHOTOSHOP = "Photoshop 3.0\u0000";

function readJpeg(bytes: Buffer, texts: string[]): void {
  for (let at = 2; at < bytes.length; ) {
    if (bytes[at] !== 0xff) throw new Error(`no marker at byte ${at}`);
    while (bytes[at] === 0xff) at++;
    const marker = bytes[at++]!;
    // Standalone markers have no length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    // The first scan's entropy-coded data is the payload; EOI ends the image.
    if (marker === 0xda || marker === 0xd9) return;
    const length = bytes.readUInt16BE(at);
    const data = slice(bytes, at + 2, length - 2, `the segment ${marker.toString(16)}`);
    at += length;
    if (marker === 0xfe) texts.push(data.toString("latin1"));
    else if (marker === 0xe1 && ascii(data, 0, EXIF.length) === EXIF) readTiff(data.subarray(EXIF.length), texts);
    else if (marker === 0xe1 && ascii(data, 0, XMP_NS.length) === XMP_NS) texts.push(data.toString("utf8", XMP_NS.length));
    else if (marker === 0xe1 && ascii(data, 0, XMP_EXTENSION.length) === XMP_EXTENSION) texts.push(data.toString("utf8", XMP_EXTENSION.length + 40));
    else if (marker === 0xed && ascii(data, 0, PHOTOSHOP.length) === PHOTOSHOP) readPhotoshop(data.subarray(PHOTOSHOP.length), texts);
  }
}

/** Photoshop image resources: the IPTC record (0x0404) is text datasets; a thumbnail (0x040C) is not read. */
function readPhotoshop(data: Buffer, texts: string[]): void {
  for (let at = 0; at + 12 <= data.length && ascii(data, at, 4) === "8BIM"; ) {
    const id = data.readUInt16BE(at + 4);
    const nameLength = data[at + 6]!;
    const sizeAt = at + 6 + nameLength + 1 + ((nameLength + 1) % 2);
    const size = data.readUInt32BE(sizeAt);
    const body = slice(data, sizeAt + 4, size, "a Photoshop resource");
    if (id === 0x0404) texts.push(body.toString("latin1"));
    at = sizeAt + 4 + size + (size % 2);
  }
}

// ---- ISO BMFF ---------------------------------------------------------------------

/** Boxes whose children can hold udta, meta or an XMP uuid box. */
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "moof", "traf", "edts"]);
const XMP_UUID = "be7acfcb97a942e89c71999491e3afac";

function readBoxes(bytes: Buffer, from: number, to: number, texts: string[], depth: number): void {
  if (depth > 16) throw new Error("boxes nest more than 16 deep");
  for (let at = from; at + 8 <= to; ) {
    let size = bytes.readUInt32BE(at);
    const type = ascii(bytes, at + 4, 4);
    let header = 8;
    if (size === 1) {
      size = Number(bytes.readBigUInt64BE(at + 8));
      header = 16;
    } else if (size === 0) size = to - at;
    if (size < header || at + size > to) throw new Error(`the ${type} box runs past its parent`);
    const body = bytes.subarray(at + header, at + size);
    at += size;
    // mdat (the samples) and every other box is skipped: only these hold text.
    if (type === "udta" || type === "meta") texts.push(body.toString("latin1"));
    else if (type === "uuid" && body.length >= 16 && body.toString("hex", 0, 16) === XMP_UUID) texts.push(body.toString("utf8", 16));
    else if (CONTAINERS.has(type)) readBoxes(bytes, at - size + header, at, texts, depth + 1);
  }
}

// ---- Fonts ------------------------------------------------------------------------

function readFont(bytes: Buffer, texts: string[]): void {
  const signature = ascii(bytes, 0, 4);
  if (signature === "wOFF") readWoff(bytes, texts);
  else if (signature === "wOF2") readWoff2(bytes, texts);
  else {
    const tables = bytes.readUInt16BE(4);
    for (let i = 0; i < tables; i++) {
      const record = 12 + 16 * i;
      if (ascii(bytes, record, 4) === "name") readName(slice(bytes, bytes.readUInt32BE(record + 8), bytes.readUInt32BE(record + 12), "the name table"), texts);
    }
  }
}

/** Each name record: platforms 0 and 3 are UTF-16BE, platform 1 one byte a character. */
function readName(table: Buffer, texts: string[]): void {
  const count = table.readUInt16BE(2);
  const storage = table.readUInt16BE(4);
  for (let i = 0; i < count; i++) {
    const record = 6 + 12 * i;
    const platform = table.readUInt16BE(record);
    const text = slice(table, storage + table.readUInt16BE(record + 10), table.readUInt16BE(record + 8), "a name record");
    texts.push(platform === 0 || platform === 3 ? Buffer.from(text.subarray(0, text.length - (text.length % 2))).swap16().toString("utf16le") : text.toString("latin1"));
  }
}

function readWoff(bytes: Buffer, texts: string[]): void {
  const tables = bytes.readUInt16BE(12);
  const [metaOffset, metaLength] = [bytes.readUInt32BE(24), bytes.readUInt32BE(28)];
  if (metaLength > 0) texts.push(inflate(slice(bytes, metaOffset, metaLength, "the metadata block")).toString("utf8"));
  for (let i = 0; i < tables; i++) {
    const record = 44 + 20 * i;
    if (ascii(bytes, record, 4) !== "name") continue;
    const [offset, compLength, origLength] = [bytes.readUInt32BE(record + 4), bytes.readUInt32BE(record + 8), bytes.readUInt32BE(record + 12)];
    const data = slice(bytes, offset, compLength, "the name table");
    readName(compLength < origLength ? inflate(data) : data, texts);
  }
}

/** The WOFF2 known-tag table up to loca (index 11); later known tags are never the name table. */
const WOFF2_TAGS = ["cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm", "glyf", "loca"];

function readWoff2(bytes: Buffer, texts: string[]): void {
  if (ascii(bytes, 4, 4) === "ttcf") throw new Error("a WOFF2 font collection is not read");
  const tables = bytes.readUInt16BE(12);
  const compressed = bytes.readUInt32BE(20);
  const [metaOffset, metaLength] = [bytes.readUInt32BE(28), bytes.readUInt32BE(32)];
  if (metaLength > 0) texts.push(brotliDecompressSync(slice(bytes, metaOffset, metaLength, "the metadata block"), { maxOutputLength: MAX_INFLATED }).toString("utf8"));
  let at = 48;
  const base128 = () => {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = bytes[at++]!;
      if (i === 0 && byte === 0x80) throw new Error("a table length has a leading zero");
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("a table length is longer than five bytes");
  };
  let offset = 0;
  let name: { offset: number; length: number } | null = null;
  for (let i = 0; i < tables; i++) {
    const flags = bytes[at++]!;
    const index = flags & 0x3f;
    const tag = index === 63 ? ascii(bytes, (at += 4) - 4, 4) : (WOFF2_TAGS[index] ?? `#${index}`);
    const version = flags >> 6;
    const origLength = base128();
    // glyf and loca are transformed unless their version is 3; every other table only when its version is not 0.
    const transformed = tag === "glyf" || tag === "loca" ? version !== 3 : version !== 0;
    const length = transformed ? base128() : origLength;
    if (tag === "name") name = { offset, length };
    offset += length;
  }
  if (name === null) return;
  const stream = brotliDecompressSync(slice(bytes, at, compressed, "the compressed tables"), { maxOutputLength: MAX_INFLATED });
  readName(slice(stream, name.offset, name.length, "the name table"), texts);
}
