// What an icon or screenshot is, read from its bytes: the type from the magic
// bytes and the width from the header. The extension never decides.

export type ImageType = "png" | "jpeg" | "webp" | "svg";

const EXTENSIONS: Readonly<Record<string, ImageType>> = { ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".webp": "webp", ".svg": "svg" };

/** The type an extension promises, or null. */
export function typeOfExtension(path: string): ImageType | null {
  const match = /\.[A-Za-z]+$/.exec(path);
  return match === null ? null : (EXTENSIONS[match[0].toLowerCase()] ?? null);
}

const starts = (bytes: Uint8Array, offset: number, expected: readonly number[]) => expected.every((byte, index) => bytes[offset + index] === byte);
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** The raster type of `bytes`, or "svg" for SVG text, or null. */
export function imageType(bytes: Uint8Array): ImageType | null {
  if (starts(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (starts(bytes, 0, [0xff, 0xd8, 0xff])) return "jpeg";
  if (starts(bytes, 0, ascii("RIFF")) && starts(bytes, 8, ascii("WEBP"))) return "webp";
  if (svgRoot(bytes)) return "svg";
  return null;
}

/** UTF-8 text whose first element, after an XML declaration, doctype and comments, is <svg>. */
function svgRoot(bytes: Uint8Array): boolean {
  if (bytes.some((byte) => byte === 0)) return false;
  let text = Buffer.from(bytes).toString("utf8").replace(/^﻿/, "");
  for (;;) {
    text = text.trimStart();
    const skipped = /^(<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)/i.exec(text);
    if (skipped === null) break;
    text = text.slice(skipped[0].length);
  }
  return /^<svg[\s>]/i.test(text);
}

/** Why an SVG can't be served as an icon (it would run code or reach out), or null. */
export function svgProblem(bytes: Uint8Array): string | null {
  if (!svgRoot(bytes)) return "is not SVG text with an <svg> root";
  const text = Buffer.from(bytes).toString("utf8");
  if (/<script[\s>]/i.test(text)) return "has a <script>";
  if (/<foreignObject[\s>]/i.test(text)) return "has a <foreignObject>";
  if (/\son[a-z]+\s*=/i.test(text)) return "has an event handler attribute";
  if (/javascript:/i.test(text)) return "has a javascript: URL";
  if (/(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(text)) return "loads an external resource";
  return null;
}

/** The pixel width a raster header declares, or null when the header can't be read. */
export function imageWidth(bytes: Uint8Array, type: ImageType): number | null {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "png") return view.length >= 24 && starts(view, 12, ascii("IHDR")) ? view.readUInt32BE(16) : null;
  if (type === "webp") {
    if (view.length < 30) return null;
    if (starts(view, 12, ascii("VP8X"))) return 1 + view.readUIntLE(24, 3);
    if (starts(view, 12, ascii("VP8L"))) return 1 + (((view[22]! & 0x3f) << 8) | view[21]!);
    if (starts(view, 12, ascii("VP8 "))) return view.readUInt16LE(26) & 0x3fff;
    return null;
  }
  if (type === "jpeg") {
    // Walk the segments to the first start-of-frame marker (SOF0–SOF15 but DHT, JPG and DAC).
    let at = 2;
    while (at + 9 <= view.length) {
      if (view[at] !== 0xff) return null;
      const marker = view[at + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return view.readUInt16BE(at + 7);
      at += 2 + view.readUInt16BE(at + 2);
    }
    return null;
  }
  return null;
}
