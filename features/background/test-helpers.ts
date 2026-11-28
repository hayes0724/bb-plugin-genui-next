// Shared fixtures for the background feature's tests. Not imported by the
// plugin bundles.
import { vi } from "vitest";
import type { LookupFn } from "./download";

/** A buffer whose bytes are `index % 251`, so slices are easy to assert. */
function patterned(size: number): Buffer {
  const buffer = Buffer.alloc(size);
  for (let index = 0; index < size; index += 1) buffer[index] = index % 251;
  return buffer;
}

function withHead(size: number, head: Buffer): Buffer {
  const buffer = patterned(Math.max(size, head.length));
  head.copy(buffer, 0);
  return buffer;
}

export const mp4 = (size = 4096) =>
  withHead(size, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42")]));

export const webm = (size = 256) =>
  withHead(size, Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]));

export const png = (size = 128) =>
  withHead(size, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

export const jpeg = (size = 128) =>
  withHead(size, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

export const webp = (size = 128) =>
  withHead(
    size,
    Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBP")]),
  );

export const html = () => Buffer.from("<!doctype html><title>not media</title>".padEnd(64));

export const PUBLIC_ADDRESS = "93.184.216.34";

/** DNS stub: hosts resolve to the addresses given, else to a public address. */
export function lookupStub(table: Record<string, string[]> = {}): LookupFn {
  return async (host) =>
    (table[host] ?? [PUBLIC_ADDRESS]).map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    }));
}

export type RouteHandler = () => Response;

/** A fetch stub keyed by URL string; unknown URLs answer 404. */
export function fetchStub(routes: Record<string, RouteHandler>) {
  return vi.fn(async (input: string | URL | Request) => {
    const handler = routes[String(input instanceof Request ? input.url : input)];
    return handler === undefined
      ? new Response("missing", { status: 404, statusText: "Not Found" })
      : handler();
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

export const ok = (body: Buffer, contentType = "application/octet-stream") =>
  new Response(new Uint8Array(body), { headers: { "content-type": contentType } });

export const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });
