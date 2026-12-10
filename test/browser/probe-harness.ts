// Loads a browser probe as the runner does, and runs a stub page's evaluate callbacks as Puppeteer
// does, for the probe tests in this directory.
//
// The runner (the live drive's loadProbe) puts bb-dom.js before the probe, so the probe's code sees
// BB, the registry of BB's selectors, and evaluates the result in a vm. Puppeteer sends an evaluate
// callback to the page as its source text, so the callback sees the page's globals and its own
// arguments, never the probe's scope. A stub that called the callback directly would let it read
// BB, PARAMS or any probe constant, pass here and throw in the live page: runInPage rebuilds it from
// its source instead.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The probes' sleep helper, and the shortened one the tests use by default. */
export const SLEEP = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));";
export const SLEEP_FAST = "const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms / 50));";

type Options = {
  /** Exact text replacements, each required to be present: [from, to]. Default: the sleep, shortened 50 times. */
  replace?: ReadonlyArray<readonly [string, string]>;
  /** More names in the probe's scope (a virtual Date, say). */
  globals?: Record<string, unknown>;
};
export type Probe = (browser: unknown, base: string, params: unknown) => Promise<string>;

const REGISTRY = join(__dirname, "bb-dom.js");

/** Compiles probe source as the runner does, with bb-dom.js first. */
export function loadProbeSource(source: string, { replace = [[SLEEP, SLEEP_FAST]], globals = {} }: Options): Probe {
  let body = source;
  for (const [from, to] of replace) {
    if (!body.includes(from)) throw new Error(`the probe no longer has ${JSON.stringify(from)}; update its test`);
    body = body.replace(from, to);
  }
  const at = body.lastIndexOf("\nJSON.stringify(");
  if (at < 0) throw new Error("the probe does not end with JSON.stringify(...)");
  body = `${body.slice(0, at)}\nreturn JSON.stringify(${body.slice(at + "\nJSON.stringify(".length)}`;
  const registry = existsSync(REGISTRY) ? readFileSync(REGISTRY, "utf8") : "";
  const names = Object.keys(globals);
  const compiled = new Function("browser", "BASE", "PARAMS", ...names, `return (async () => {${registry}\n${body}\n})();`);
  return (browser, base, params) => compiled(browser, base, params, ...names.map((name) => globals[name]));
}

/** Loads test/browser/<name>.js. */
export const loadProbe = (name: string, options: Options = {}): Probe => loadProbeSource(readFileSync(join(__dirname, `${name}.js`), "utf8"), options);

/**
 * Runs an evaluate callback as Puppeteer does: rebuilt from its source in the page (this jsdom
 * window), called with only its arguments. A string is evaluated as an expression. Elements pass
 * through, as an ElementHandle's own evaluate passes its element.
 */
export function runInPage<A extends unknown[], R>(fn: ((...args: A) => R) | string, ...args: A): R {
  for (const arg of args) if (typeof arg === "function") throw new TypeError("a function can't be an evaluate argument: Puppeteer sends arguments as data");
  if (typeof fn === "string") return new Function(`return (${fn});`)() as R;
  let rebuilt: (...args: A) => R;
  try {
    rebuilt = new Function(`return (${fn.toString()});`)() as (...args: A) => R;
  } catch (error) {
    throw new Error(`the evaluate callback does not rebuild from its source, as Puppeteer would send it: ${(error as Error).message}`);
  }
  return rebuilt(...args);
}
