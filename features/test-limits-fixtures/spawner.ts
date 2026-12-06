// A local module that starts a child process, for the fixture below. The bare
// `child_process` specifier, not `node:child_process`, so both are covered.
import { execFileSync } from "child_process";

export const runNode = (code: string) => execFileSync(process.execPath, ["-e", code], { encoding: "utf8" });
