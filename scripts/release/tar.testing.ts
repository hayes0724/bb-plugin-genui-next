// A small tar writer for the release-check tests: ustar entries, pax "x"/"g"
// records and GNU "L"/"K" long names, so the reader's rows build exactly the
// archive they mean. Test-only.
import { gzipSync } from "node:zlib";

export interface TarEntry {
  /** The header's name field (cut to 100 bytes, as a writer would). */
  readonly name: string;
  readonly data?: string | Buffer;
  /** "0" file (default), "5" directory, "2" symlink, "1" hard link, … */
  readonly type?: string;
  readonly linkname?: string;
  readonly prefix?: string;
  /** Records for a pax "x" header before this entry. */
  readonly pax?: Record<string, string>;
  /** A GNU "L" long name before this entry. */
  readonly longName?: string;
  /** A GNU "K" long link before this entry. */
  readonly longLink?: string;
}

const octal = (n: number, width: number) => `${n.toString(8).padStart(width - 1, "0")}\0`;

function header(name: string, size: number, type: string, linkname = "", prefix = ""): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write(octal(0o644, 8), 100, "latin1");
  block.write(octal(0, 8), 108, "latin1");
  block.write(octal(0, 8), 116, "latin1");
  block.write(octal(size, 12), 124, "latin1");
  block.write(octal(0, 12), 136, "latin1");
  block.write("        ", 148, "latin1");
  block.write(type, 156, "latin1");
  block.write(linkname.slice(0, 100), 157, "utf8");
  block.write("ustar\0", 257, "latin1");
  block.write("00", 263, "latin1");
  block.write(prefix.slice(0, 155), 345, "utf8");
  let sum = 0;
  for (const b of block) sum += b;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}

const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);

export function paxData(records: Record<string, string>): Buffer {
  return Buffer.concat(
    Object.entries(records).map(([key, value]) => {
      const body = ` ${key}=${value}\n`;
      let length = Buffer.byteLength(body) + 1;
      while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
      return Buffer.from(`${length}${body}`);
    }),
  );
}

export function tar(entries: readonly TarEntry[], globalPax?: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const meta = (type: string, data: Buffer) => parts.push(header("././@Meta", data.length, type), padded(data));
  if (globalPax !== undefined) meta("g", paxData(globalPax));
  for (const entry of entries) {
    if (entry.pax !== undefined) meta("x", paxData(entry.pax));
    if (entry.longName !== undefined) meta("L", Buffer.from(`${entry.longName}\0`));
    if (entry.longLink !== undefined) meta("K", Buffer.from(`${entry.longLink}\0`));
    const data = typeof entry.data === "string" ? Buffer.from(entry.data) : (entry.data ?? Buffer.alloc(0));
    parts.push(header(entry.name, data.length, entry.type ?? "0", entry.linkname, entry.prefix), padded(data));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

/** A directory's files as an npm pack tarball (every entry under package/), gzipped. */
export function packFiles(files: ReadonlyMap<string, Buffer>): Buffer {
  return gzipSync(tar([...files].map(([path, data]) => (path.length + 8 > 100 ? { name: `package/${path}`.slice(0, 100), pax: { path: `package/${path}` }, data } : { name: `package/${path}`, data }))));
}
