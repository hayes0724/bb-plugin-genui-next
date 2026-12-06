// Server-side URL fetch for "add by URL". A pasted URL runs with the BB
// server's network access, so every hop is checked against private ranges,
// the size cap is enforced while streaming, and the type is sniffed from the
// first bytes so an HTML page is refused before the rest is read.
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent } from "undici";
import { isIP, type LookupFunction } from "node:net";
import { SNIFF_BYTES, sniffMedia, type SniffedMedia } from "./media";
import {
  BackgroundError,
  MAX_MEDIA_BYTES,
  formatBytes,
} from "./model";

export const MAX_REDIRECTS = 5;
export const DOWNLOAD_TIMEOUT_MS = 60_000;

export type LookupFn = (
  host: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = (host) => dnsLookup(host, { all: true });

const UNSUPPORTED_TYPE_MESSAGE =
  "That file isn't a supported type. GenUI Next accepts MP4, WebM, PNG, JPEG, and WebP.";

/** Accepts http and https URLs without embedded credentials. */
export function parseDownloadUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BackgroundError("invalid_url", "That isn't a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BackgroundError(
      "invalid_url",
      "Only http and https URLs are supported.",
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new BackgroundError(
      "invalid_url",
      "URLs with a username or password aren't supported.",
    );
  }
  return url;
}

function blockedIpv4(octets: number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  return (
    a === 0 || // "this host" and 0.0.0.0, which connects to localhost
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && c === 0))) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Expands an IPv6 literal to eight hextets, or null when it is malformed. */
function expandIpv6(address: string): number[] | null {
  let text = address;
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail !== null) {
    const [a, b, c, d] = tail.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ];
    text = `${text.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string | undefined) =>
    part === undefined || part === "" ? [] : part.split(":");
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...Array<string>(missing > 0 ? missing : 0).fill("0"), ...rest];
  const hextets = groups.map((group) => Number.parseInt(group, 16));
  if (hextets.length !== 8 || hextets.some((n) => Number.isNaN(n) || n > 0xffff)) {
    return null;
  }
  return hextets;
}

/**
 * True for non-public ranges, including CGNAT, multicast, reserved and NAT64.
 * Also blocks loopback, link-local, private, and unspecified addresses: 127/8,
 * 10/8, 172.16/12, 192.168/16, 169.254/16, 0/8, ::1, ::, fc00::/7, fe80::/10,
 * and IPv4 addresses mapped into IPv6. Anything that is not an IP is blocked.
 */
export function isBlockedAddress(address: string): boolean {
  const zone = address.indexOf("%");
  const ip = (zone === -1 ? address : address.slice(0, zone)).toLowerCase();
  const family = isIP(ip);
  if (family === 4) return blockedIpv4(ip.split(".").map(Number));
  if (family !== 6) return true;
  const hextets = expandIpv6(ip);
  if (hextets === null) return true;
  const [h0 = 0, , , , , h5 = 0, h6 = 0, h7 = 0] = hextets;
  const v4 = [h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff];
  if (hextets.slice(0, 5).every((value) => value === 0)) {
    if (h5 === 0xffff) return blockedIpv4(v4); // ::ffff:a.b.c.d, as URLs write ::ffff:7f00:1
    if (h5 === 0) {
      if (h6 === 0 && h7 <= 1) return true; // :: and ::1
      return blockedIpv4(v4); // ::a.b.c.d, the deprecated IPv4-compatible form
    }
  }
  return (h0 === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((n) => n === 0)) ||
    (h0 & 0xff00) === 0xff00 || (h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Resolves the host and refuses it when any address is private or local. */
export async function assertPublicHost(
  hostname: string,
  lookup: LookupFn,
  signal: AbortSignal,
): Promise<Array<{ address: string; family: number }>> {
  const host =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await raceAbort(lookup(host), signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new BackgroundError("fetch_failed", `Couldn't find ${hostname}.`);
  }
  if (addresses.length === 0) {
    throw new BackgroundError("fetch_failed", `Couldn't find ${hostname}.`);
  }
  if (addresses.some(({ address }) => isBlockedAddress(address))) {
    throw new BackgroundError(
      "blocked_host",
      `${hostname} is on a private or local network, so GenUI Next won't download from it.`,
    );
  }
  return addresses;
}

/** Socket DNS lookup uses only this hop's already vetted answers. */
export function pinnedLookup(addresses: Array<{ address: string; family: number }>): LookupFunction {
  return (_host, opts, callback) => {
    const eligible = addresses.filter((entry) => !opts.family || entry.family === opts.family);
    const first = eligible[0];
    if (!first) { callback(new Error("No vetted address for this family"), "", 0); return; }
    if (opts.all) callback(null, eligible);
    else callback(null, first.address, first.family);
  };
}

export interface DownloadOptions<T = SniffedMedia> {
  /**
   * Decides the type from the first `sniffBytes` bytes, or refuses the body
   * with `unsupportedMessage`. Default: the backdrop's media sniffer.
   */
  sniff?: (head: Uint8Array) => T | null;
  sniffBytes?: number;
  /** The Accept header; default the backdrop's media types. */
  accept?: string;
  unsupportedMessage?: string;
  fetch?: typeof fetch;
  lookup?: LookupFn;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  /** Aborts the download, for example when the CLI caller disconnects. */
  signal?: AbortSignal;
}

export interface DownloadResult<T = SniffedMedia> {
  bytes: Buffer;
  /** The URL that served the bytes, after redirects. */
  finalUrl: URL;
  media: T;
}

/** What one download sniffs with: the sniffer, its window and its refusal. */
interface Sniffing<T> {
  sniff: (head: Uint8Array) => T | null;
  bytes: number;
  message: string;
}

const MEDIA_ACCEPT = "video/*,image/*;q=0.9,*/*;q=0.1";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

class DownloadTimeout extends Error {}

async function readBody<T>(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  sniffing: Sniffing<T>,
): Promise<{ bytes: Buffer; media: T }> {
  const limitMessage = (size?: number) =>
    `That file is ${size === undefined ? "larger" : formatBytes(size)}; the limit is ${formatBytes(maxBytes)}.`;
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new BackgroundError("too_large", limitMessage(declared));
  }
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new BackgroundError("fetch_failed", "The server sent an empty response.");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let media: T | null = null;
  try {
    for (;;) {
      // The abort is raced here too, so a body that ignores it cannot outlive
      // the timeout.
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new BackgroundError("too_large", limitMessage());
      }
      chunks.push(value);
      if (media === null && total >= sniffing.bytes) {
        media = sniffing.sniff(Buffer.concat(chunks).subarray(0, sniffing.bytes));
        if (media === null) {
          throw new BackgroundError("unsupported_type", sniffing.message);
        }
      }
    }
  } catch (error) {
    // Release the connection whatever stopped the read.
    reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = Buffer.concat(chunks);
  media ??= sniffing.sniff(bytes.subarray(0, sniffing.bytes));
  if (media === null) {
    throw new BackgroundError("unsupported_type", sniffing.message);
  }
  return { bytes, media };
}

/**
 * Downloads one file. Follows at most `maxRedirects` redirects, checking
 * every hop's host first, and gives up after `timeoutMs` for the whole
 * transfer. The defaults sniff for the backdrop's media; another feature
 * passes its own sniffer, window, Accept header and refusal.
 */
export async function downloadMedia(rawUrl: string, options?: DownloadOptions<SniffedMedia>): Promise<DownloadResult<SniffedMedia>>;
export async function downloadMedia<T>(
  rawUrl: string,
  options: DownloadOptions<T> & { sniff: (head: Uint8Array) => T | null },
): Promise<DownloadResult<T>>;
export async function downloadMedia<T>(rawUrl: string, options: DownloadOptions<T> = {}): Promise<DownloadResult<T>> {
  const sniffing: Sniffing<T> = {
    sniff: options.sniff ?? (sniffMedia as unknown as (head: Uint8Array) => T | null),
    bytes: options.sniffBytes ?? SNIFF_BYTES,
    message: options.unsupportedMessage ?? UNSUPPORTED_TYPE_MESSAGE,
  };
  const fetchImpl = options.fetch ?? fetch;
  const lookup = options.lookup ?? defaultLookup;
  const maxBytes = options.maxBytes ?? MAX_MEDIA_BYTES;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  let url = parseDownloadUrl(rawUrl);

  const controller = new AbortController();
  const agents: Agent[] = [];
  const timer = setTimeout(
    () => controller.abort(new DownloadTimeout()),
    timeoutMs,
  );
  const relayAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", relayAbort, { once: true });
  if (options.signal?.aborted) relayAbort();

  try {
    for (let redirects = 0; ; redirects += 1) {
      const addresses = await assertPublicHost(url.hostname, lookup, controller.signal);
      const agent = new Agent({ connect: { lookup: pinnedLookup(addresses) } });
      agents.push(agent);
      const init: RequestInit & { dispatcher: Agent } = {
        dispatcher: agent,
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: options.accept ?? MEDIA_ACCEPT },
      };
      const response = await fetchImpl(url, init);
      if (REDIRECT_STATUSES.has(response.status)) {
        await response.body?.cancel();
        if (redirects >= maxRedirects) {
          throw new BackgroundError(
            "fetch_failed",
            `The URL redirected more than ${maxRedirects} times.`,
          );
        }
        const location = response.headers.get("location");
        if (location === null) {
          throw new BackgroundError(
            "fetch_failed",
            "The server redirected without saying where.",
          );
        }
        url = parseDownloadUrl(new URL(location, url).href);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new BackgroundError(
          "fetch_failed",
          `The server answered ${response.status}${response.statusText === "" ? "" : ` ${response.statusText}`}.`,
        );
      }
      const { bytes, media } = await readBody(response, maxBytes, controller.signal, sniffing);
      return { bytes, finalUrl: url, media };
    }
  } catch (error) {
    if (error instanceof BackgroundError) throw error;
    if (controller.signal.aborted) {
      if (controller.signal.reason instanceof DownloadTimeout) {
        throw new BackgroundError(
          "timeout",
          `The download timed out after ${Math.round(timeoutMs / 1000)} s.`,
        );
      }
      throw new BackgroundError("fetch_failed", "The download was cancelled.");
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new BackgroundError("fetch_failed", `Couldn't download that URL: ${detail}`);
  } finally {
    await Promise.all(agents.map((agent) => agent.destroy()));
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", relayAbort);
  }
}
