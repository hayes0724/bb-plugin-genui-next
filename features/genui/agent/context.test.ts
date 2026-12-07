// The revision token names what the fence would accept: it moves
// with the library and the status, and not with style or with what only
// search reads (tags, purpose).
import { describe, expect, it } from "vitest";
import { componentPath, DEFAULT_LIBRARIES, stylePath } from "../paths";
import { agentContextOf, revisionOf } from "./context";
import { GAUGE_PACK, viewOf, withBuiltins } from "./scenarios.fixture";

const core = (values: Record<string, unknown> = {}) => viewOf(withBuiltins(), DEFAULT_LIBRARIES, values).source;

describe("the revision token", () => {
  it("is the catalog revision and a hash, the same for the same view", () => {
    const a = agentContextOf(core(), []);
    expect(a.rev).toMatch(/^\d+\.[0-9a-f]{12}$/);
    expect(a.rev.split(".")[0]).toBe(String(a.answer.catalogRev));
    expect(agentContextOf(core(), []).rev).toBe(a.rev);
  });

  it("moves when a component is turned off", () => {
    expect(agentContextOf(core({ [componentPath("core/text@1")]: false }), []).rev).not.toBe(agentContextOf(core(), []).rev);
  });

  it("does not move for a style edit", () => {
    expect(agentContextOf(core({ [stylePath("density")]: "compact" }), []).rev).toBe(agentContextOf(core(), []).rev);
  });

  it("moves with the status: an issue the fence shows", () => {
    expect(agentContextOf(core(), [{ code: "builtin", message: "x" }]).rev).not.toBe(agentContextOf(core(), []).rev);
  });

  it("moves when the answer passes the size the fence takes, and reports it", () => {
    const tiny = agentContextOf(core(), [], { maxBytes: 100 });
    expect(tiny.status.map((issue) => issue.code)).toContain("too_large");
    expect(tiny.rev).not.toBe(agentContextOf(core(), []).rev);
    // The vocabulary is still the whole one: search and describe keep working.
    expect([...tiny.vocabulary.callable].sort()).toEqual(["CoreCardV1", "CoreStackV1", "CoreTableV1", "CoreTextV1", "InteractiveButtonV1", "InteractiveMetricV1", "InteractiveSliderV1"]);
  });

  it("includes the plugin version", () => {
    const source = core();
    expect(revisionOf(agentContextOf(source, []).answer, [], "9.9.9")).not.toBe(revisionOf(agentContextOf(source, []).answer, [], "0.0.1"));
  });

  it("moves when another library is turned on", () => {
    const both = viewOf(withBuiltins([GAUGE_PACK]), [...DEFAULT_LIBRARIES, "acme"]).source;
    const coreOnly = viewOf(withBuiltins([GAUGE_PACK]), DEFAULT_LIBRARIES).source;
    expect(agentContextOf(both, []).rev).not.toBe(agentContextOf(coreOnly, []).rev);
  });
});
