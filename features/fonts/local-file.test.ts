// The fonts CLI's local file reader: every path either reads exactly the
// file's bytes or is refused with the reason the CLI shows. Real temp
// directories, a FIFO and a device included.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_FONT_FILE_BYTES } from "./format";
import { FontError } from "./library";
import { readLocalFont } from "./local-file";
import { woff2 } from "./test-helpers";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const FONT = woff2(1200, 4);

/** cwd/ holds fonts/a.woff2, a link to it, a link out, a directory, a FIFO, an empty and an oversized file; outside/ holds b.woff2. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), "local-font-"));
  dirs.push(base);
  const cwd = join(base, "cwd");
  const outside = join(base, "outside");
  mkdirSync(join(cwd, "fonts", "dir.woff2"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(cwd, "fonts", "a.woff2"), FONT);
  writeFileSync(join(outside, "b.woff2"), FONT);
  symlinkSync(join(cwd, "fonts", "a.woff2"), join(cwd, "fonts", "in.woff2"));
  symlinkSync(join(outside, "b.woff2"), join(cwd, "fonts", "out.woff2"));
  execFileSync("mkfifo", [join(cwd, "fonts", "pipe.woff2")]);
  writeFileSync(join(cwd, "fonts", "empty.woff2"), "");
  writeFileSync(join(cwd, "fonts", "big.woff2"), "x");
  truncateSync(join(cwd, "fonts", "big.woff2"), MAX_FONT_FILE_BYTES + 1);
  return { base, cwd, outside };
}

async function outcome(promise: Promise<Buffer>): Promise<string> {
  try {
    const bytes = await promise;
    return bytes.equals(FONT) ? "read" : "other bytes";
  } catch (error) {
    if (error instanceof FontError) return error.reason;
    throw error;
  }
}

describe("readLocalFont", () => {
  it("reads a file inside the working directory and refuses every other path with its reason", async () => {
    const t = setup();
    const rows: Array<[string, string | undefined, string, string]> = [
      ["relative, inside", t.cwd, "fonts/a.woff2", "read"],
      ["./-relative, inside", t.cwd, "./fonts/a.woff2", "read"],
      ["absolute, inside", t.cwd, join(t.cwd, "fonts", "a.woff2"), "read"],
      ["../ that stays inside", t.cwd, "fonts/../fonts/a.woff2", "read"],
      ["a symlink to a file inside", t.cwd, "fonts/in.woff2", "read"],
      ["../ out of it", t.cwd, "../outside/b.woff2", "escape"],
      ["absolute, outside", t.cwd, join(t.outside, "b.woff2"), "escape"],
      ["a symlink to a file outside", t.cwd, "fonts/out.woff2", "escape"],
      ["a directory", t.cwd, "fonts/dir.woff2", "not_a_file"],
      ["a FIFO (opened without blocking)", t.cwd, "fonts/pipe.woff2", "not_a_file"],
      ["a device", "/dev", "zero", "not_a_file"],
      ["past the size cap", t.cwd, "fonts/big.woff2", "too_large"],
      ["an empty file", t.cwd, "fonts/empty.woff2", "unsupported_type"],
      ["a missing file", t.cwd, "fonts/none.woff2", "not_found"],
      ["an empty path", t.cwd, "", "not_found"],
      ["a missing working directory", join(t.base, "gone"), "a.woff2", "not_found"],
      ["no working directory", undefined, "fonts/a.woff2", "no_working_directory"],
    ];
    const results = [];
    for (const [name, cwd, path] of rows) results.push([name, await outcome(readLocalFont(cwd, path))]);
    expect(results).toEqual(rows.map(([name, , , expected]) => [name, expected]));
  });

  it("refuses a file swapped for a link out between the check and the open", async () => {
    const t = setup();
    const swap = (real: string) => {
      unlinkSync(real);
      symlinkSync(join(t.outside, "b.woff2"), real);
    };
    expect(await outcome(readLocalFont(t.cwd, "fonts/a.woff2", { beforeOpen: swap }))).toBe("escape");
  });

  it("refuses a parent folder swapped for a link out between the check and the open, by the opened descriptor's path", async () => {
    const t = setup();
    // O_NOFOLLOW guards only the final component: the open follows the linked folder to outside/a.woff2,
    // a regular font file, so only the descriptor's own path shows it left the working directory.
    writeFileSync(join(t.outside, "a.woff2"), FONT);
    const swap = () => {
      renameSync(join(t.cwd, "fonts"), join(t.cwd, "fonts-moved"));
      symlinkSync(t.outside, join(t.cwd, "fonts"));
    };
    expect(await outcome(readLocalFont(t.cwd, "fonts/a.woff2", { beforeOpen: swap }))).toBe("escape");
  });

  it("says where the file must be", async () => {
    const t = setup();
    await expect(readLocalFont(t.cwd, "../outside/b.woff2")).rejects.toThrow("../outside/b.woff2 resolves outside the working directory.");
  });
});
