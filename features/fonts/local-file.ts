// A font file named on the command line (`bb genui-next fonts add --file`),
// read by the plugin server on the machine running BB's server. A plugin CLI
// command runs in the server, so the server reads the path. Server only.
//
// It is read with the theme packages' reader (shared/package-file.ts), rooted
// at the command's working directory: the path, relative or absolute, must
// resolve inside it; the file is opened without following a final symlink,
// its descriptor must be the file checked, it must be a regular file of at
// most the library's size, and the bytes must be exactly those checked. The
// caller picks the working directory, so this guards against a slip (a `../`,
// a stray absolute path), not against the caller. The library then sniffs the
// bytes: nothing that is not a WOFF2, WOFF, TTF or OTF file is stored.
import { MAX_FONT_FILE_BYTES } from "./format";
import { FontError, type FontErrorReason } from "./library";
import { openPackageFile, PackageFileError, type PackageFileFailure, type PackageFileOptions } from "../shared/package-file";

const REASONS: Readonly<Record<PackageFileFailure, FontErrorReason>> = {
  escape: "escape",
  not_found: "not_found",
  not_a_file: "not_a_file",
  too_large: "too_large",
  unavailable: "unavailable",
  unsupported_type: "unsupported_type",
};

export const PLACE = "the working directory";

/** The bytes of `path` inside `cwd`, or a FontError with the reader's reason. */
export async function readLocalFont(
  cwd: string | undefined,
  path: string,
  seams: Pick<PackageFileOptions, "beforeOpen" | "openedPath"> = {},
): Promise<Buffer> {
  if (cwd === undefined || cwd === "") {
    throw new FontError("no_working_directory", "This command has no working directory, so it cannot read a file.");
  }
  if (path === "") throw new FontError("not_found", "Give the font file's path.");
  let file;
  try {
    file = await openPackageFile(cwd, path, { maxBytes: MAX_FONT_FILE_BYTES, place: PLACE, ...seams });
  } catch (error) {
    if (error instanceof PackageFileError) throw new FontError(REASONS[error.code], error.message);
    throw error;
  }
  try {
    return await file.read();
  } catch (error) {
    if (error instanceof PackageFileError) throw new FontError(REASONS[error.code], error.message);
    throw error;
  } finally {
    await file.close();
  }
}
