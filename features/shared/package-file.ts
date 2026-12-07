// Reading a file a theme package ships, for the stagers that import a
// preset's packaged assets (features/background/stage.ts, features/fonts),
// and a font file the fonts CLI reads from its working directory. Server only.
//
// It works in two steps, so a stager can build its source key from the file's
// stamp and answer from its memo without reading a byte:
//
// - `openPackageFile` checks containment and the file before handing it back:
//   the canonical path and the path of the descriptor actually opened both lie
//   inside the package's canonical root, the open does not follow a final
//   symlink, the file is regular and within `maxBytes`;
// - `read()` reads it, and refuses a file that grew, shrank or was rewritten
//   after it was opened, and an empty one.
import { constants, readlinkSync } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";

export type PackageFileFailure = "escape" | "not_found" | "not_a_file" | "too_large" | "unavailable" | "unsupported_type";

/** Why a packaged file was refused. The codes are the stagers' failure codes. */
export class PackageFileError extends Error {
  constructor(
    readonly code: PackageFileFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface PackageFileOptions {
  maxBytes: number;
  /** What the root is, in messages (default "the theme package"); the fonts CLI reads from "the working directory". */
  place?: string;
  /** Test seam: runs between the path check and the open, with the checked path. */
  beforeOpen?: (real: string) => void | Promise<void>;
  /** The path of an open descriptor, or null where it cannot be read. Default: /proc/self/fd. */
  openedPath?: (fd: number) => string | null;
}

export interface PackageFile {
  size: number;
  /** `size:mtimeNs:ino`, for a source key that changes when the file does. */
  stamp: string;
  /** The file's bytes, exactly as checked at open. */
  read(): Promise<Buffer>;
  close(): Promise<void>;
}

function procPath(fd: number): string | null {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    return null;
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;

const MiB = 1024 * 1024;
const limitText = (maxBytes: number) => (maxBytes % MiB === 0 ? `${maxBytes / MiB} MB` : `${maxBytes} byte`);

/** Opens `file` (`./`-relative) inside `rootDir` after canonical containment, and checks the descriptor it got. */
async function openContained(rootDir: string, file: string, options: PackageFileOptions): Promise<FileHandle> {
  const place = options.place ?? "the theme package";
  const Place = place.charAt(0).toUpperCase() + place.slice(1);
  let root: string;
  try {
    root = await realpath(rootDir);
    if (!(await stat(root)).isDirectory()) throw new PackageFileError("not_found", `${Place} is not a directory.`);
  } catch (error) {
    if (error instanceof PackageFileError) throw error;
    throw new PackageFileError("not_found", `${Place} cannot be found.`);
  }
  const candidate = resolve(root, file);
  const inside = (path: string) => path.startsWith(root + sep);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw new PackageFileError("escape", `${file} is a symlink loop.`);
    throw new PackageFileError("not_found", `${file} is not in ${place}.`);
  }
  if (!inside(real)) throw new PackageFileError("escape", `${file} resolves outside ${place}.`);
  await options.beforeOpen?.(real);
  let handle: FileHandle;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === "ELOOP") throw new PackageFileError("escape", `${file} changed to a symlink.`);
    throw new PackageFileError("not_found", `${file} cannot be opened.`);
  }
  try {
    // The descriptor's own path, so a directory swapped between the check and
    // the open is caught. Where it cannot be read, check the path again.
    const opened = (options.openedPath ?? procPath)(handle.fd);
    if (opened !== null) {
      if (opened !== real) throw new PackageFileError("escape", `${file} moved outside ${place}.`);
    } else {
      const again = await realpath(candidate).catch(() => null);
      const [now, held] = await Promise.all([again === null ? null : stat(again, { bigint: true }), handle.stat({ bigint: true })]);
      if (again !== real || now === null || now.dev !== held.dev || now.ino !== held.ino) {
        throw new PackageFileError("escape", `${file} moved outside ${place}.`);
      }
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Opens a packaged file for a stager: every check that needs no read happens here. */
export async function openPackageFile(rootDir: string, file: string, options: PackageFileOptions): Promise<PackageFile> {
  const handle = await openContained(rootDir, file, options);
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new PackageFileError("not_a_file", `${file} is not a regular file.`);
    if (info.size > BigInt(options.maxBytes)) {
      throw new PackageFileError("too_large", `${file} is larger than the ${limitText(options.maxBytes)} limit.`);
    }
    const size = Number(info.size);
    return {
      size,
      stamp: `${info.size}:${info.mtimeNs}:${info.ino}`,
      async read() {
        // The size checked at open, plus one byte to notice a file that grew.
        const buffer = Buffer.alloc(size + 1);
        let length = 0;
        for (;;) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
          if (length === buffer.length) break;
        }
        // The bytes must be exactly the file that was checked: a file that grew
        // is refused as too large; one that shrank or was rewritten in place
        // (another size or modification time) as unavailable, so a Retry reads
        // it again once it is stable.
        const after = await handle.stat({ bigint: true });
        if (length > size || after.size > info.size) {
          throw new PackageFileError("too_large", `${file} grew while it was being read.`);
        }
        if (length < size || after.size !== info.size || after.mtimeNs !== info.mtimeNs) {
          throw new PackageFileError("unavailable", `${file} changed while it was being read. Try again once it is stable.`);
        }
        if (length === 0) throw new PackageFileError("unsupported_type", `${file} is empty.`);
        return buffer.subarray(0, length);
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
