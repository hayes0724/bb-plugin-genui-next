// Font bytes for the fonts feature's tests: the smallest files each format's
// checks accept, padded with a pattern so files of one format differ by size
// and seed. Not imported by the plugin bundles.
import type { FontFormat } from "./format";

function patterned(size: number, seed: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) buffer[index] = (index * 7 + seed) % 251;
  return buffer;
}

/** A WOFF2 or WOFF file: signature, flavor, `length` = the file size, `numTables`. */
function woffLike(signature: string, header: number, size: number, seed: number, numTables: number): Buffer {
  const buffer = patterned(Math.max(size, header), seed);
  buffer.write(signature, 0, "latin1");
  buffer.writeUInt32BE(0x00010000, 4);
  buffer.writeUInt32BE(buffer.length, 8);
  buffer.writeUInt16BE(numTables, 12);
  return buffer;
}

/** A TrueType or OpenType file: version, `numTables`, and room for its table directory. */
function sfnt(version: Buffer, size: number, seed: number, numTables: number): Buffer {
  const buffer = patterned(Math.max(size, 12 + 16 * numTables), seed);
  version.copy(buffer, 0);
  buffer.writeUInt16BE(numTables, 4);
  return buffer;
}

export const woff2 = (size = 400, seed = 0, numTables = 4) => woffLike("wOF2", 48, size, seed, numTables);
export const woff = (size = 400, seed = 0, numTables = 4) => woffLike("wOFF", 44, size, seed, numTables);
export const ttf = (size = 400, seed = 0, numTables = 4) => sfnt(Buffer.from([0, 1, 0, 0]), size, seed, numTables);
export const ttfTrue = (size = 400, seed = 0, numTables = 4) => sfnt(Buffer.from("true", "latin1"), size, seed, numTables);
export const otf = (size = 400, seed = 0, numTables = 4) => sfnt(Buffer.from("OTTO", "latin1"), size, seed, numTables);

export const fontOf: Record<FontFormat, (size?: number, seed?: number) => Buffer> = { woff2, woff, ttf, otf };
