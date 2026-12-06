// Test-only: counts the reads made through any open FileHandle on a file
// under a directory. It spies on the FileHandle prototype itself, so it sees a
// read the code under test does not report (one moved to open time, or before
// a memo check). A read that bypasses FileHandle (fs.readFile(path), a
// stream from a path) is not counted; the packaged-file reader reads only
// through its handle.
import { readlinkSync, realpathSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";

const READ_METHODS = ["read", "readv", "readFile", "readLines", "createReadStream", "readableWebStream"] as const;

export interface HandleReads {
  /** Reads so far through a handle on a file under the directory. */
  readonly count: number;
  restore(): void;
}

export async function countHandleReads(directory: string): Promise<HandleReads> {
  const probe = await open(fileURLToPath(import.meta.url), "r");
  const prototype = Object.getPrototypeOf(probe) as Record<string, unknown>;
  await probe.close();
  const root = `${realpathSync(directory)}/`;
  // The descriptor's path when the call is made; where /proc cannot say, count it.
  const under = (fd: number) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).startsWith(root);
    } catch {
      return true;
    }
  };
  let count = 0;
  const spies = READ_METHODS.filter((name) => typeof prototype[name] === "function").map((name) => {
    const original = prototype[name] as (...args: unknown[]) => unknown;
    return vi.spyOn(prototype as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation(function (
      this: FileHandle,
      ...args: unknown[]
    ) {
      if (under(this.fd)) count += 1;
      return original.apply(this, args);
    });
  });
  return {
    get count() {
      return count;
    },
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}
