// The shared packaged-file reader: containment and the size cap at open, the
// changed-while-read checks in read(), and nothing read until read() is
// called. The stagers' own tables (background/stage.test.ts, and the fonts
// stager's) drive it through each feature's memo. Real temp directories.
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { countHandleReads } from "./handle-reads.fixture";
import { openPackageFile, PackageFileError } from "./package-file";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup() {
  const base = mkdtempSync(join(tmpdir(), "package-file-"));
  dirs.push(base);
  const root = join(base, "theme");
  const outside = join(base, "outside");
  mkdirSync(join(root, "assets"), { recursive: true });
  mkdirSync(outside);
  return { base, root, outside };
}

const bytesOf = (size: number) => Buffer.from(Array.from({ length: size }, (_, index) => index % 251));

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PackageFileError) return error.code;
    throw error;
  }
  return "ok";
}

describe("openPackageFile", () => {
  it("opens a contained regular file: its size and stamp, and its bytes only on read()", async () => {
    const t = setup();
    const bytes = bytesOf(3000);
    writeFileSync(join(t.root, "assets/a.bin"), bytes);
    const file = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 4000 });
    try {
      expect(file.size).toBe(3000);
      expect(file.stamp).toMatch(/^3000:\d+:\d+$/);
      expect((await file.read()).equals(bytes)).toBe(true);
    } finally {
      await file.close();
    }
  });

  it("checks containment and the size cap at open, before any read", async () => {
    const t = setup();
    writeFileSync(join(t.outside, "secret.bin"), bytesOf(10));
    symlinkSync(join(t.outside, "secret.bin"), join(t.root, "assets/link.bin"));
    writeFileSync(join(t.root, "assets/big.bin"), bytesOf(10));
    truncateSync(join(t.root, "assets/big.bin"), 4001);
    mkdirSync(join(t.root, "assets/dir.bin"));
    expect(await failure(openPackageFile(t.root, "./assets/link.bin", { maxBytes: 4000 }))).toBe("escape");
    expect(await failure(openPackageFile(t.root, "./assets/big.bin", { maxBytes: 4000 }))).toBe("too_large");
    expect(await failure(openPackageFile(t.root, "./assets/dir.bin", { maxBytes: 4000 }))).toBe("not_a_file");
    expect(await failure(openPackageFile(t.root, "./assets/none.bin", { maxBytes: 4000 }))).toBe("not_found");
    expect(await failure(openPackageFile(join(t.base, "missing"), "./a.bin", { maxBytes: 4000 }))).toBe("not_found");
  });

  it("names its root in messages: the theme package by default, or the place given", async () => {
    const t = setup();
    symlinkSync(join(t.outside), join(t.root, "assets/out"));
    writeFileSync(join(t.outside, "a.bin"), bytesOf(10));
    await expect(openPackageFile(t.root, "./assets/out/a.bin", { maxBytes: 4000 })).rejects.toThrow("./assets/out/a.bin resolves outside the theme package.");
    await expect(openPackageFile(t.root, "../outside/a.bin", { maxBytes: 4000, place: "the working directory" })).rejects.toThrow(
      "../outside/a.bin resolves outside the working directory.",
    );
    await expect(openPackageFile(join(t.base, "missing"), "./a.bin", { maxBytes: 4000, place: "the working directory" })).rejects.toThrow(
      "The working directory cannot be found.",
    );
  });

  it("names the size cap from maxBytes", async () => {
    const t = setup();
    writeFileSync(join(t.root, "assets/big.bin"), bytesOf(10));
    truncateSync(join(t.root, "assets/big.bin"), 8 * 1024 * 1024 + 1);
    await expect(openPackageFile(t.root, "./assets/big.bin", { maxBytes: 8 * 1024 * 1024 })).rejects.toThrow(
      "./assets/big.bin is larger than the 8 MB limit.",
    );
  });

  it("checks a file that changed after open in read(): grew, shrank, or empty", async () => {
    const t = setup();
    const path = join(t.root, "assets/a.bin");
    writeFileSync(path, bytesOf(3000));
    const grew = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 8000 });
    appendFileSync(path, bytesOf(10));
    expect(await failure(grew.read())).toBe("too_large");
    await grew.close();

    writeFileSync(path, bytesOf(3000));
    const shrank = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 8000 });
    truncateSync(path, 100);
    expect(await failure(shrank.read())).toBe("unavailable");
    await shrank.close();

    writeFileSync(path, Buffer.alloc(0));
    const empty = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 8000 });
    expect(await failure(empty.read())).toBe("unsupported_type");
    await empty.close();
  });

  it("runs beforeOpen between the path check and the open, and reads nothing at open", async () => {
    const t = setup();
    writeFileSync(join(t.root, "assets/a.bin"), bytesOf(50));
    const beforeOpen = vi.fn();
    const file = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 100, beforeOpen });
    expect(beforeOpen).toHaveBeenCalledWith(expect.stringMatching(/assets\/a\.bin$/));
    // Truncated to nothing after open: a read at open would have seen 50 bytes.
    truncateSync(join(t.root, "assets/a.bin"), 0);
    expect(await failure(file.read())).toBe("unavailable");
    await file.close();
  });
  it("performs no read through the file's handle until read() is called", async () => {
    const t = setup();
    writeFileSync(join(t.root, "assets/a.bin"), bytesOf(3000));
    const reads = await countHandleReads(t.root);
    try {
      const file = await openPackageFile(t.root, "./assets/a.bin", { maxBytes: 4000 });
      expect(reads.count, "reads at open").toBe(0);
      await file.read();
      expect(reads.count).toBeGreaterThan(0);
      await file.close();
    } finally {
      reads.restore();
    }
  });
});
