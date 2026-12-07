// @vitest-environment jsdom
//
// The native views are total over partial props: while a fence streams, any
// prop may be missing, empty or the wrong type, and a view must not throw.
// Table's two implementations pass one identical set of data, slot and
// accessibility fixtures.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CORE_PACK, INTERACTIVE_PACK } from "../engine";
import { STYLE_DEFAULTS, STYLE_LEAVES, type DescriptorInput } from "../schema";
import { FENCE_VIEWS } from "./views";

afterEach(cleanup);

const renderNode = (value: unknown) => (typeof value === "string" ? value : null);
const ODD = [undefined, null, "", 0, 7, true, [], {}, ["x"], [null, 3], { type: "element" }];

/** Every renderer key the built-in packs ship, with the descriptor it renders: canonical views, then alternates. */
const PACKS = [CORE_PACK, INTERACTIVE_PACK];
const served: Array<[string, DescriptorInput]> = PACKS.flatMap((pack) => [
  ...pack.components!.map((d): [string, DescriptorInput] => [(d.implementation as { rendererKey: string }).rendererKey, d]),
  ...(pack.bindings ?? []).map((b): [string, DescriptorInput] => [b.rendererKey, pack.components!.find((d) => d.id === b.contractId)!]),
]);

describe("the native views", () => {
  it("cover every renderer key the built-in packs ship", () => {
    expect(served.map(([key]) => key).sort()).toEqual([
      "core.card",
      "core.stack",
      "core.table",
      "core.table-stacked",
      "core.text",
      "interactive.button",
      "interactive.metric",
      "interactive.slider",
    ]);
    for (const [key] of served) expect(FENCE_VIEWS[key], key).toBeDefined();
  });

  // Every view but the Slider's: it reads the fence's store and throws on a
  // range that is not one, by design (its node says so);
  // fence-reactive.test.tsx renders every prefix of its example inside a fence.
  for (const [key, descriptor] of served.filter(([key]) => key !== "interactive.slider")) {
    const names = descriptor.props!.map((p) => p.name);
    const example = descriptor.examples[0]!.props as Record<string, unknown>;

    it(`${key} renders every prefix of its example's arguments`, () => {
      const View = FENCE_VIEWS[key]!;
      for (let n = 0; n <= names.length; n++) {
        const props = Object.fromEntries(names.slice(0, n).map((name) => [name, example[name] ?? []]));
        expect(() => render(<View props={props} renderNode={renderNode} />), `${key} with ${n} props`).not.toThrow();
        cleanup();
      }
    });

    it(`${key} renders each prop missing or of the wrong type`, () => {
      const View = FENCE_VIEWS[key]!;
      for (const name of names) {
        for (const odd of ODD) {
          const props = { ...example, [name]: odd };
          if (odd === undefined) delete props[name];
          expect(() => render(<View props={props} renderNode={renderNode} />), `${key}.${name} = ${JSON.stringify(odd)}`).not.toThrow();
          cleanup();
        }
      }
    });
  }
});

// --- Table: one fixture set, both implementations. --------------------------

const COLUMNS = ["Check", "Result", "Time"];
const ROWS = [
  ["Lint", "Passed", "12 s"],
  ["Unit tests", "Passed", "48 s"],
  ["Build", "Failed", "3 s"],
];

/**
 * The elements of `role` in `scope`, in order, with the accessible names
 * Testing Library computes for them (its name matcher is handed each one).
 */
function named(scope: HTMLElement, role: string): Array<[HTMLElement, string]> {
  const names = new Map<HTMLElement, string>();
  const found = within(scope).getAllByRole(role, {
    name: (name, element) => {
      names.set(element as HTMLElement, name);
      return true;
    },
  });
  return found.map((element) => [element, names.get(element)!]);
}

/** What assistive technology reads from the one table on the page. */
function readTable(name?: string) {
  const tables = named(document.body, "table");
  expect(tables).toHaveLength(1);
  const [[table, tableName]] = tables as [[HTMLElement, string]];
  if (name !== undefined) expect(tableName).toBe(name);
  const [header, ...rows] = within(table).getAllByRole("row");
  return {
    table,
    name: tableName,
    columns: named(header!, "columnheader").map(([, n]) => n),
    rows: rows.map((row) => named(row, "cell").map(([, n]) => n)),
  };
}

describe("the grid's scroller", () => {
  it("is the one focusable element, named without the caption, so the caption is announced once", () => {
    const View = FENCE_VIEWS["core.table"]!;
    const { container } = render(<View props={{ columns: COLUMNS, rows: ROWS, caption: "Checks" }} renderNode={renderNode} />);
    expect([...container.querySelectorAll("[tabindex]")].map((e) => [e.getAttribute("role"), e.getAttribute("tabindex")])).toEqual([["group", "0"]]);
    const names = [...named(container, "group"), ...named(container, "table")].map(([, name]) => name);
    expect(names).toEqual(["Scrollable table", "Checks"]);
  });
});

describe.each(["core.table", "core.table-stacked"])("Table through %s", (key) => {
  const show = (props: Record<string, unknown>) => {
    const View = FENCE_VIEWS[key]!;
    return render(<View props={props} renderNode={renderNode} />);
  };

  it("is one table named by its caption, with its column headers and each row's cells in order", () => {
    show({ columns: COLUMNS, rows: ROWS, caption: "Checks" });
    expect(screen.getAllByRole("table")).toHaveLength(1);
    const read = readTable("Checks");
    expect(read.columns).toEqual(COLUMNS);
    expect(read.rows).toEqual(ROWS);
    expect(screen.getByText("Checks")).toBeTruthy();
  });

  it("leaves a short row's trailing cells empty and drops cells past the last column", () => {
    show({ columns: COLUMNS, rows: [["Lint"], ["Build", "Failed", "3 s", "extra", "more"]] });
    expect(readTable().rows).toEqual([
      ["Lint", "", ""],
      ["Build", "Failed", "3 s"],
    ]);
    expect(screen.queryByText(/extra|more/)).toBeNull();
  });

  it("shows at most 12 columns", () => {
    const columns = Array.from({ length: 13 }, (_, i) => `C${i}`);
    show({ columns, rows: [columns.map((c) => `${c}r0`)] });
    const read = readTable();
    expect(read.columns).toEqual(columns.slice(0, 12));
    expect(read.rows).toEqual([columns.slice(0, 12).map((c) => `${c}r0`)]);
  });

  it("shows at most 200 rows", () => {
    // Rows by role without names or the hidden check: computing them for
    // every cell of 200 rows is slow under load. The rows above read names.
    const rows = Array.from({ length: 201 }, (_, i) => [`r${i}`]);
    const { container } = show({ columns: ["Row"], rows });
    const [, ...body] = within(screen.getByRole("table")).getAllByRole("row", { hidden: true });
    expect(body).toHaveLength(200);
    expect(within(body.at(-1)!).getAllByRole("cell", { hidden: true }).map((cell) => cell.textContent?.replace(/^Row: /, ""))).toEqual(["r199"]);
    expect(container.textContent).not.toContain("r200");
  });

  it("has no name without a caption", () => {
    show({ columns: COLUMNS, rows: ROWS });
    expect(readTable().name).toBe("");
  });

  it("shows a footer below the rows, outside the table, and nothing for an empty one", () => {
    show({ columns: COLUMNS, rows: ROWS, caption: "Checks", footer: "2 of 3 passed" });
    const footer = screen.getByText("2 of 3 passed");
    expect(footer.closest('table, [role="table"], tr, [role="row"]')).toBeNull();
    const { table } = readTable("Checks");
    expect(table.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    const { container } = show({ columns: COLUMNS, rows: ROWS });
    expect(container.querySelector("[data-gnx-table-footer]")).toBeNull();
  });
});

describe("each view's look", () => {
  // A component's resolved style (look.ts) changes what its view draws, leaf
  // by leaf; the defaults draw what the view drew before style existed. The
  // Slider is drawn with its look in style-section.test.tsx, in a fence.
  const styled = [...CORE_PACK.components!, ...INTERACTIVE_PACK.components!].filter((d) => {
    const key = (d.implementation as { rendererKey: string }).rendererKey;
    return (d.style ?? []).length > 0 && key in FENCE_VIEWS && key !== "interactive.slider";
  });
  const classesOf = (element: Element | null) => [...(element?.querySelectorAll("*") ?? []), element].map((e) => e?.getAttribute("class") ?? "").join("|");

  it("covers the built-ins that declare style", () => {
    expect(styled.map((d) => d.id)).toEqual(["core/card@1", "core/stack@1", "interactive/button@1"]);
  });

  it("draws the card as before with no style set", () => {
    const Card = FENCE_VIEWS["core.card"]!;
    const { container } = render(<Card props={{ title: "T" }} renderNode={renderNode} />);
    const card = container.querySelector('[data-gnx-fence-view="core.card"]')!;
    expect(new Set(card.getAttribute("class")!.split(" "))).toEqual(new Set(["rounded-lg", "border", "border-border", "bg-card", "p-3", "text-card-foreground"]));
    expect(card.hasAttribute("data-gnx-look")).toBe(false);
  });

  for (const descriptor of styled) {
    const key = (descriptor.implementation as { rendererKey: string }).rendererKey;
    const example = descriptor.examples[0]!.props as Record<string, unknown>;
    const View = FENCE_VIEWS[key]!;
    const draw = (look?: Record<string, string>) => {
      const { container } = render(<View props={example} renderNode={renderNode} look={look} />);
      const root = container.querySelector(`[data-gnx-fence-view="${key}"]`);
      const drawn = { classes: classesOf(root), look: root?.getAttribute("data-gnx-look") ?? null };
      cleanup();
      return drawn;
    };

    it(`${key} draws its defaults as no style, and every other value of each leaf it supports differently`, () => {
      const plain = draw();
      const defaults = Object.fromEntries(descriptor.style!.map((leaf) => [leaf, STYLE_DEFAULTS[leaf]]));
      expect(draw(defaults).classes).toBe(plain.classes);
      for (const leaf of descriptor.style!) {
        for (const value of STYLE_LEAVES[leaf].filter((v) => v !== STYLE_DEFAULTS[leaf])) {
          const drawn = draw({ ...defaults, [leaf]: value });
          expect(drawn.classes, `${leaf}=${value}`).not.toBe(plain.classes);
          expect(drawn.look, `${leaf}=${value}`).toContain(`${leaf}=${value}`);
        }
      }
    });
  }
});
