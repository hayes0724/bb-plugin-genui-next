import { describe, expect, it } from "vitest";
import { componentPath, DEFAULT_LIBRARIES } from "../paths";
import type { PackInput } from "../schema";
import { component, pack } from "../test-fixtures";
import { agentContextOf, type AgentContext } from "./context";
import { poolOf, type PoolEntry } from "./pool";
import { hundred, viewOf, withBuiltins } from "./scenarios.fixture";
import { CURSOR_MAX, decodeCursor, encodeCursor, listKeyOf, rowOf, search, searchAnswer, type SearchParams } from "./search";
import { bytesOf, ROW_MAX, TOOL_TEXT_MAX } from "./text";

const setOf = (extra: PackInput[], libraries: string[] = []) => {
  const context = agentContextOf(viewOf(withBuiltins(extra), [...DEFAULT_LIBRARIES, ...libraries]).source, [], { hasView: () => true });
  return { context, pool: poolOf(context) };
};
const core = setOf([]);
const big = (() => {
  const context = agentContextOf(hundred().source, [], { hasView: () => true });
  return { context, pool: poolOf(context) };
})();

/** A page's parts: its first line, the rows, and the cursor (or null at the end). */
function pageOf(text: string) {
  const lines = text.split("\n");
  const last = lines[lines.length - 1]!;
  return { first: lines[0]!, count: lines[1]!, rows: lines.slice(2, -1), next: last === "end" ? null : last.replace(/^next: /, "") };
}

/** Every row from a search and its cursors, in order. */
function walk({ context, pool }: { context: AgentContext; pool: PoolEntry[] }, params: SearchParams): string[][] {
  const pages: string[][] = [];
  let result = searchAnswer(context, pool, params);
  for (;;) {
    expect(result.refused, result.text).toBe(false);
    expect(bytesOf(result.text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const page = pageOf(result.text);
    expect(page.rows.length).toBeGreaterThan(0);
    pages.push(page.rows);
    if (page.next === null) return pages;
    result = searchAnswer(context, pool, { cursor: page.next });
  }
}

const WIDE: PackInput = pack(
  "wide",
  Array.from({ length: 30 }, (_, i) =>
    component(`wide/w${String(i).padStart(2, "0")}@1`, { alias: `WideW${String(i).padStart(2, "0")}V1`, purpose: "€".repeat(160), tags: ["wide", `t${i}`] }),
  ),
);

describe("search order and rows", () => {
  it("ranks an exact alias or ID, then an alias prefix, then a tag, then the rest, ties by alias", () => {
    const { pool } = setOf([WIDE], ["wide"]);
    expect(search(pool, "corecardv1").map((m) => m.entry.alias)).toEqual(["CoreCardV1"]);
    expect(search(pool, "core/text@1").map((m) => m.entry.alias)).toEqual(["CoreTextV1"]);
    expect(search(pool, "CORE").map((m) => m.entry.alias)).toEqual(["CoreCardV1", "CoreStackV1", "CoreTableV1", "CoreTextV1"]);
    expect(search(core.pool, "text").map((m) => [m.entry.alias, m.rank])).toEqual([["CoreTextV1", 3]]);
    expect(search(core.pool, "corec").map((m) => [m.entry.alias, m.rank])).toEqual([["CoreCardV1", 1]]);
    expect(search(pool, "t1").slice(0, 2).map((m) => [m.entry.alias, m.rank, m.tags])).toEqual([
      ["WideW01V1", 2, ["t1"]],
      ["WideW10V1", 2, ["t10"]],
    ]);
    expect(search(pool, "wide t2").map((m) => m.entry.alias)).toEqual(["WideW02V1", "WideW20V1", "WideW21V1", "WideW22V1", "WideW23V1", "WideW24V1", "WideW25V1", "WideW26V1", "WideW27V1", "WideW28V1", "WideW29V1"]);
    expect(search(pool, "").length).toBe(37); // 30 wide, 4 core, 3 interactive
    expect(search(pool, "nothing like this")).toEqual([]);
  });

  it("writes a row with the stand-in reason and matched tags, the purpose cut first", () => {
    const { pool } = setOf([WIDE], ["wide"]);
    const [match] = search(pool, "WideW03V1");
    const row = rowOf({ ...match!, tags: ["wide"] });
    expect(row.startsWith("WideW03V1 (wide/w03@1): ")).toBe(true);
    expect(row.endsWith(" [tags: wide]")).toBe(true);
    expect(bytesOf(row)).toBeLessThanOrEqual(ROW_MAX);
    expect(row).toContain("…");
    const off = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES, { [componentPath("core/text@1")]: false }).source, []);
    const text = search(poolOf(off), "coretextv1")[0]!;
    expect(rowOf(text)).toBe("CoreTextV1 (core/text@1) [unavailable: component-off]: A paragraph of plain text.");
  });

  it("keys the list by everything search reads, not by the query", () => {
    const tagged = setOf([pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["meter"] })])], ["acme"]);
    const retagged = setOf([pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["dial"] })])], ["acme"]);
    expect(listKeyOf(tagged.pool)).not.toBe(listKeyOf(retagged.pool));
    expect(tagged.context.rev).toBe(retagged.context.rev);
    expect(listKeyOf(core.pool)).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("search pages", () => {
  it("pages core and the 100-contract catalog at sizes 1 and 25, the walk equal to the full list", () => {
    for (const set of [core, big]) {
      const full = search(set.pool, "").map(rowOf);
      for (const limit of [1, 25]) {
        const pages = walk(set, { limit });
        expect(pages.flat()).toEqual(full);
        expect(pages.every((rows, i) => rows.length === limit || i === pages.length - 1)).toBe(true);
      }
    }
  });

  it("says the count and the range, and ends with `end`", () => {
    const text = searchAnswer(core.context, core.pool, { query: "core", limit: 2 }).text;
    expect(pageOf(text).first).toBe(`ok ${core.context.rev}`);
    expect(pageOf(text).count).toBe("4 matches, showing 1-2:");
    const second = searchAnswer(core.context, core.pool, { cursor: pageOf(text).next! }).text;
    expect(second.split("\n").slice(1)).toEqual([
      "4 matches, showing 3-4:",
      "CoreTableV1 (core/table@1): Rows and columns, with headings, for comparing values.",
      "CoreTextV1 (core/text@1): A paragraph of plain text.",
      "end",
    ]);
    expect(searchAnswer(core.context, core.pool, { query: "zebra" }).text).toBe(`ok ${core.context.rev}\n0 matches.\nend`);
  });

  it("continues from the cursor alone or with the same query, and refuses a different query", () => {
    const first = pageOf(searchAnswer(core.context, core.pool, { query: "core", limit: 1 }).text);
    const alone = searchAnswer(core.context, core.pool, { cursor: first.next! });
    const same = searchAnswer(core.context, core.pool, { cursor: first.next!, query: "core" });
    expect(alone).toEqual(same);
    expect(pageOf(alone.text).rows).toEqual(["CoreStackV1 (core/stack@1): Lays out its children in a column or a row."]);
    expect(searchAnswer(core.context, core.pool, { cursor: first.next!, query: "text" })).toMatchObject({ refused: true, text: expect.stringMatching(/^refused: bad-cursor\n/) });
    // limit given with a cursor overrides the cursor's page size
    expect(pageOf(searchAnswer(core.context, core.pool, { cursor: first.next!, limit: 5 }).text).rows).toHaveLength(3);
  });

  it("refuses a malformed cursor or a tampered offset as bad-cursor", () => {
    const k = listKeyOf(core.pool);
    const bad = (cursor: string) => expect(searchAnswer(core.context, core.pool, { cursor }).text.split("\n")[0]).toBe("refused: bad-cursor");
    for (const o of [-1, 0, 1.5, 4, 5]) bad(encodeCursor({ k, q: "core", o, n: 1 }));
    expect(pageOf(searchAnswer(core.context, core.pool, { cursor: encodeCursor({ k, q: "core", o: 3, n: 1 }) }).text).rows).toHaveLength(1);
    for (const n of [0, 26, 2.5]) bad(encodeCursor({ k, q: "", o: 1, n }));
    bad(encodeCursor({ k, q: "x".repeat(201), o: 1, n: 1 }));
    bad("not base64!");
    bad(Buffer.from("[1,2]").toString("base64url"));
    bad(Buffer.from(JSON.stringify({ k, q: "", o: 1, n: 1, x: 1 })).toString("base64url"));
    bad(Buffer.from(JSON.stringify({ k, q: "", o: 1 })).toString("base64url"));
    bad(Buffer.from([0xff, 0xfe, 0x7b]).toString("base64url"));
    bad(`${encodeCursor({ k, q: "", o: 1, n: 1 })}A`);
  });

  it("checks the cursor's list key before its offset bound", () => {
    const stale = encodeCursor({ k: "0".repeat(16), q: "core", o: 99, n: 1 });
    expect(searchAnswer(core.context, core.pool, { cursor: stale }).text.split("\n")[0]).toBe(`refused: stale-cursor ${core.context.rev}`);
  });

  it("refuses a cursor across a tags-only change as stale, while the check token holds", () => {
    const tagged = setOf([pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["meter"] })])], ["acme"]);
    const retagged = setOf([pack("acme", [component("acme/gauge@1", { alias: "AcmeGaugeV1", tags: ["dial"] })])], ["acme"]);
    const first = pageOf(searchAnswer(tagged.context, tagged.pool, { limit: 1 }).text);
    expect(searchAnswer(retagged.context, retagged.pool, { cursor: first.next! })).toEqual({
      refused: true,
      text: `refused: stale-cursor ${retagged.context.rev}\nThe component list changed since this cursor was made. Search again.`,
    });
    expect(retagged.context.rev).toBe(tagged.context.rev);
  });

  it("pages with the largest cursor a 200-character query makes", () => {
    const query = "\u0001".repeat(200);
    const cursor = encodeCursor({ k: listKeyOf(core.pool), q: query, o: 1, n: 25 });
    expect(cursor.length).toBeLessThanOrEqual(CURSOR_MAX);
    expect(cursor.length).toBeGreaterThan(1_600);
    expect(decodeCursor(cursor)).toEqual({ k: listKeyOf(core.pool), q: query, o: 1, n: 25 });
    // No match, so the offset is past the results: decoded, and refused only by the bound.
    expect(searchAnswer(core.context, core.pool, { cursor }).text).toBe("refused: bad-cursor\nThe cursor points past the results. Search again.");
  });

  it("shows fewer rows than asked when they would pass the bound, and walks the whole list", () => {
    const wide = setOf([WIDE], ["wide"]);
    const first = searchAnswer(wide.context, wide.pool, { query: "wide", limit: 25 });
    expect(bytesOf(first.text)).toBeLessThanOrEqual(TOOL_TEXT_MAX);
    const rows = pageOf(first.text).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThan(25);
    expect(walk(wide, { query: "wide", limit: 25 }).flat()).toEqual(search(wide.pool, "wide").map(rowOf));
  });

  it("says when fences cannot render, and still searches", () => {
    const tiny = agentContextOf(viewOf(withBuiltins(), DEFAULT_LIBRARIES).source, [], { maxBytes: 100 });
    const text = searchAnswer(tiny, poolOf(tiny), { query: "core" }).text;
    expect(text.split("\n").slice(0, 3)).toEqual([`ok ${tiny.rev}`, "4 matches, showing 1-4:", "Fences cannot render right now (too_large)."]);
  });
});
