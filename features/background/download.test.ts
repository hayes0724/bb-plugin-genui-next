import { describe, expect, it, vi } from "vitest";
import {
  assertPublicHost,
  downloadMedia,
  isBlockedAddress,
  parseDownloadUrl,
  pinnedLookup,
} from "./download";
import { BackgroundError } from "./model";
import {
  fetchStub,
  html,
  lookupStub,
  mp4,
  ok,
  png,
  redirect,
} from "./test-helpers";

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BackgroundError) return error.reason;
    throw error;
  }
  throw new Error("expected a BackgroundError, but the call succeeded");
}

describe("parseDownloadUrl", () => {
  it("accepts http and https", () => {
    expect(parseDownloadUrl("https://example.com/a.mp4").hostname).toBe("example.com");
    expect(parseDownloadUrl(" http://example.com/a.png ").protocol).toBe("http:");
  });

  it.each([
    ["not a url"],
    [""],
    ["ftp://example.com/a.mp4"],
    ["file:///etc/passwd"],
    ["javascript:alert(1)"],
    ["data:video/mp4;base64,AAAA"],
    ["https://user:secret@example.com/a.mp4"],
  ])("rejects %j as invalid_url", (raw) => {
    expect(() => parseDownloadUrl(raw)).toThrowError(BackgroundError);
    try {
      parseDownloadUrl(raw);
    } catch (error) {
      expect((error as BackgroundError).reason).toBe("invalid_url");
    }
  });
});

describe("isBlockedAddress", () => {
  it.each([
    "100.64.0.0", "100.127.255.255", "192.0.0.1", "198.18.0.0", "198.19.255.255",
    "224.0.0.0", "239.255.255.255", "240.0.0.0", "255.255.255.255",
    "64:ff9b::a00:1", "ff02::1", "::ffff:100.64.0.1",
    "127.0.0.1",
    "127.255.255.255",
    "10.0.0.1",
    "10.255.1.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "febf::1",
    "fe80::1%en0",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1", // how URLs serialize ::ffff:127.0.0.1
    "::ffff:10.0.0.5",
    "::ffff:a00:5",
    "::127.0.0.1",
    "not-an-ip",
    "",
  ])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    "100.63.255.255", "100.128.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255",
    "93.184.216.34",
    "8.8.8.8",
    "172.15.255.255",
    "172.32.0.1",
    "192.167.1.1",
    "169.253.1.1",
    "11.0.0.1",
    "2606:2800:220:1:248:1893:25c8:1946",
    "2001:4860:4860::8888",
    "fec0::1", // site-local is deprecated and outside the listed ranges
    "::ffff:8.8.8.8",
    "::ffff:808:808",
  ])("allows %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("assertPublicHost", () => {
  const signal = new AbortController().signal;

  it("passes a host that resolves only to public addresses", async () => {
    await expect(
      assertPublicHost("example.com", lookupStub(), signal),
    ).resolves.toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("blocks when any resolved address is private", async () => {
    const lookup = lookupStub({ "mixed.test": ["93.184.216.34", "10.0.0.9"] });
    expect(await reasonOf(assertPublicHost("mixed.test", lookup, signal))).toBe(
      "blocked_host",
    );
  });

  it("strips brackets from an IPv6 literal before resolving", async () => {
    const lookup = vi.fn(lookupStub());
    await assertPublicHost("[2606:2800:220:1::1]", lookup, signal);
    expect(lookup).toHaveBeenCalledWith("2606:2800:220:1::1");
    expect(await reasonOf(assertPublicHost("[::1]", lookupStub({ "::1": ["::1"] }), signal))).toBe(
      "blocked_host",
    );
  });

  it("reports an unresolvable host as fetch_failed", async () => {
    const lookup = async () => {
      throw new Error("ENOTFOUND");
    };
    expect(await reasonOf(assertPublicHost("nope.invalid", lookup, signal))).toBe(
      "fetch_failed",
    );
  });
});

describe("DNS pinning", () => {
  it("keeps the socket on vetted answers even when DNS changes", async () => {
    const lookup = vi.fn().mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const vetted = await assertPublicHost("rebind.test", lookup, new AbortController().signal);
    const socketLookup = pinnedLookup(vetted);
    const callback = vi.fn();
    socketLookup("rebind.test", {}, callback);
    socketLookup("rebind.test", { all: true }, callback);
    expect(callback.mock.calls).toEqual([[null, "93.184.216.34", 4], [null, vetted]]);
    expect(lookup).toHaveBeenCalledTimes(1);
    socketLookup("rebind.test", { family: 6 }, callback);
    expect(callback.mock.lastCall?.[0]).toBeInstanceOf(Error);
  });

  it("passes a dedicated dispatcher on each redirect hop", async () => {
    const fetch = fetchStub({
      "https://example.com/a": () => redirect("https://cdn.test/a"),
      "https://cdn.test/a": () => ok(mp4()),
    });
    await downloadMedia("https://example.com/a", { fetch, lookup: lookupStub() });
    const first = fetch.mock.calls[0]?.[1] as RequestInit & { dispatcher: unknown };
    const second = fetch.mock.calls[1]?.[1] as RequestInit & { dispatcher: unknown };
    expect(first.dispatcher).toBeDefined();
    expect(second.dispatcher).toBeDefined();
    expect(first.dispatcher).not.toBe(second.dispatcher);
  });
});

describe("downloadMedia", () => {
  it("downloads and sniffs an mp4, ignoring the remote content type", async () => {
    const fetch = fetchStub({
      "https://example.com/clip.mp4": () => ok(mp4(2048), "text/plain"),
    });
    const result = await downloadMedia("https://example.com/clip.mp4", {
      fetch,
      lookup: lookupStub(),
    });
    expect(result.media).toEqual({ mime: "video/mp4", kind: "video" });
    expect(result.bytes.byteLength).toBe(2048);
    expect(result.finalUrl.href).toBe("https://example.com/clip.mp4");
  });

  it("rejects wrong magic bytes as unsupported_type, even with a media extension", async () => {
    const fetch = fetchStub({ "https://example.com/clip.mp4": () => ok(html(), "video/mp4") });
    expect(
      await reasonOf(
        downloadMedia("https://example.com/clip.mp4", { fetch, lookup: lookupStub() }),
      ),
    ).toBe("unsupported_type");
  });

  it("rejects a file shorter than the sniff window as unsupported_type", async () => {
    const fetch = fetchStub({ "https://example.com/x": () => ok(Buffer.from("tiny")) });
    expect(
      await reasonOf(downloadMedia("https://example.com/x", { fetch, lookup: lookupStub() })),
    ).toBe("unsupported_type");
  });

  it("stops reading a non-media body after the first bytes", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x41));
        if (pulled > 1000) controller.close();
      },
    });
    const fetch = fetchStub({ "https://example.com/x": () => new Response(body) });
    expect(
      await reasonOf(downloadMedia("https://example.com/x", { fetch, lookup: lookupStub() })),
    ).toBe("unsupported_type");
    expect(pulled).toBeLessThan(10);
  });

  it("rejects a declared length over the cap without reading the body", async () => {
    const fetch = fetchStub({
      "https://example.com/big.mp4": () =>
        new Response(new Uint8Array(16), {
          headers: { "content-length": String(65 * 1024 * 1024) },
        }),
    });
    expect(
      await reasonOf(
        downloadMedia("https://example.com/big.mp4", { fetch, lookup: lookupStub() }),
      ),
    ).toBe("too_large");
  });

  it("enforces the cap while streaming when no length is declared", async () => {
    const chunk = mp4(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(new Uint8Array(chunk));
        if (sent >= 200) controller.close();
      },
    });
    const fetch = fetchStub({ "https://example.com/big.mp4": () => new Response(body) });
    expect(
      await reasonOf(
        downloadMedia("https://example.com/big.mp4", { fetch, lookup: lookupStub() }),
      ),
    ).toBe("too_large");
    expect(sent).toBeLessThan(70);
  });

  it("honors a smaller cap passed in options", async () => {
    const fetch = fetchStub({ "https://example.com/a.mp4": () => ok(mp4(2048)) });
    expect(
      await reasonOf(
        downloadMedia("https://example.com/a.mp4", {
          fetch,
          lookup: lookupStub(),
          maxBytes: 1000,
        }),
      ),
    ).toBe("too_large");
  });

  it("follows up to five redirects and reports the final URL", async () => {
    const hops = Object.fromEntries(
      [0, 1, 2, 3, 4].map((index) => [
        `https://example.com/r${index}`,
        () => redirect(index === 4 ? "/final.png" : `/r${index + 1}`),
      ]),
    );
    const fetch = fetchStub({ ...hops, "https://example.com/final.png": () => ok(png()) });
    const result = await downloadMedia("https://example.com/r0", {
      fetch,
      lookup: lookupStub(),
    });
    expect(result.media.mime).toBe("image/png");
    expect(result.finalUrl.href).toBe("https://example.com/final.png");
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("rejects a sixth redirect as fetch_failed", async () => {
    const hops = Object.fromEntries(
      [0, 1, 2, 3, 4, 5].map((index) => [
        `https://example.com/r${index}`,
        () => redirect(`/r${index + 1}`),
      ]),
    );
    const fetch = fetchStub(hops);
    expect(
      await reasonOf(
        downloadMedia("https://example.com/r0", { fetch, lookup: lookupStub() }),
      ),
    ).toBe("fetch_failed");
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("never lets fetch follow redirects itself", async () => {
    const fetch = fetchStub({ "https://example.com/a.mp4": () => ok(mp4()) });
    await downloadMedia("https://example.com/a.mp4", { fetch, lookup: lookupStub() });
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("checks the host of every hop and blocks a redirect to a private address", async () => {
    const lookup = lookupStub({ "internal.test": ["192.168.1.20"] });
    const fetch = fetchStub({
      "https://example.com/a": () => redirect("https://internal.test/secret.mp4"),
      "https://internal.test/secret.mp4": () => ok(mp4()),
    });
    expect(await reasonOf(downloadMedia("https://example.com/a", { fetch, lookup }))).toBe(
      "blocked_host",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("blocks a redirect to a non-http scheme as invalid_url", async () => {
    const fetch = fetchStub({ "https://example.com/a": () => redirect("file:///etc/passwd") });
    expect(
      await reasonOf(downloadMedia("https://example.com/a", { fetch, lookup: lookupStub() })),
    ).toBe("invalid_url");
  });

  it("rejects a redirect without a location", async () => {
    const fetch = fetchStub({
      "https://example.com/a": () => new Response(null, { status: 302 }),
    });
    expect(
      await reasonOf(downloadMedia("https://example.com/a", { fetch, lookup: lookupStub() })),
    ).toBe("fetch_failed");
  });

  it.each([
    ["http://127.0.0.1:38886/api/v1/threads"],
    ["http://localhost/a.mp4"],
    ["http://[::1]/a.mp4"],
    ["http://[::ffff:127.0.0.1]/a.mp4"],
    ["http://10.1.2.3/a.mp4"],
    ["http://169.254.169.254/latest/meta-data"],
    ["http://0.0.0.0:38886/"],
  ])("never fetches %s", async (url) => {
    const fetch = fetchStub({});
    // The real resolver: literals resolve to themselves and localhost to loopback.
    expect(await reasonOf(downloadMedia(url, { fetch }))).toBe("blocked_host");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a non-2xx answer as fetch_failed with the status", async () => {
    const fetch = fetchStub({});
    await expect(
      downloadMedia("https://example.com/gone.mp4", { fetch, lookup: lookupStub() }),
    ).rejects.toMatchObject({ reason: "fetch_failed", message: expect.stringContaining("404") });
  });

  it("reports a network failure as fetch_failed", async () => {
    const fetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    expect(
      await reasonOf(
        downloadMedia("https://example.com/a.mp4", { fetch, lookup: lookupStub() }),
      ),
    ).toBe("fetch_failed");
  });

  it("times out as `timeout` when the server never answers", async () => {
    const fetch = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof globalThis.fetch;
    await expect(
      downloadMedia("https://example.com/slow.mp4", {
        fetch,
        lookup: lookupStub(),
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ reason: "timeout", message: expect.stringContaining("timed out") });
  });

  it("times out while the body is still streaming", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(mp4(64)));
      },
    });
    const fetch = fetchStub({ "https://example.com/slow.mp4": () => new Response(body) });
    expect(
      await reasonOf(
        downloadMedia("https://example.com/slow.mp4", {
          fetch,
          lookup: lookupStub(),
          timeoutMs: 25,
        }),
      ),
    ).toBe("timeout");
  });

  it("times out when DNS never answers", async () => {
    const lookup = () => new Promise<never>(() => {});
    expect(
      await reasonOf(
        downloadMedia("https://example.com/a.mp4", { fetch: fetchStub({}), lookup, timeoutMs: 25 }),
      ),
    ).toBe("timeout");
  });

  it("keeps the backdrop's defaults: its accept header and its refusal text", async () => {
    const fetch = fetchStub({
      "https://example.com/clip.mp4": () => ok(mp4(2048)),
      "https://example.com/page": () => ok(html()),
    });
    await downloadMedia("https://example.com/clip.mp4", { fetch, lookup: lookupStub() });
    const init = (fetch.mock.calls[0] as [URL, RequestInit])[1];
    expect(new Headers(init.headers).get("accept")).toBe("video/*,image/*;q=0.9,*/*;q=0.1");
    await expect(downloadMedia("https://example.com/page", { fetch, lookup: lookupStub() })).rejects.toThrow(
      "That file isn't a supported type. GenUI Next accepts MP4, WebM, PNG, JPEG, and WebP.",
    );
  });

  it("takes another sniffer with its window, accept header and refusal text, and returns what it found", async () => {
    const sniff = vi.fn((head: Uint8Array) => (Buffer.from(head).toString("latin1") === "wOF2" ? ({ format: "woff2" } as const) : null));
    const options = { sniff, sniffBytes: 4, accept: "font/woff2", unsupportedMessage: "Not a font." };
    const fetch = fetchStub({
      "https://example.com/a.woff2": () => ok(Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(60)])),
      "https://example.com/clip.mp4": () => ok(mp4(2048)),
    });
    const result = await downloadMedia("https://example.com/a.woff2", { fetch, lookup: lookupStub(), ...options });
    expect(result.media).toEqual({ format: "woff2" });
    expect(result.bytes.byteLength).toBe(64);
    expect(sniff.mock.calls[0]![0]).toHaveLength(4);
    const init = (fetch.mock.calls[0] as [URL, RequestInit])[1];
    expect(new Headers(init.headers).get("accept")).toBe("font/woff2");
    await expect(downloadMedia("https://example.com/clip.mp4", { fetch, lookup: lookupStub(), ...options })).rejects.toMatchObject({
      reason: "unsupported_type",
      message: "Not a font.",
    });
  });

  it("stops when the caller aborts", async () => {
    const controller = new AbortController();
    const fetch = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ) as unknown as typeof globalThis.fetch;
    const pending = downloadMedia("https://example.com/a.mp4", {
      fetch,
      lookup: lookupStub(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new Error("caller left")), 10);
    await expect(pending).rejects.toMatchObject({ reason: "fetch_failed" });
  });
});
