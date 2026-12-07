// Table's two native views, one per implementation of core/table@1. App side.
//
// Both read the props the same way (tableOf), so the same call shows the
// same cells, and both expose the same table to assistive technology: one
// table named by its caption, its column headers, and each row's cells in
// order. The footer slot renders below the table, outside its rows.
//
// - core.table: a grid, a real <table>. It scrolls sideways inside the
//   fence when its columns are wider than the pane; the scroller is a
//   focusable group so a keyboard can scroll it too. The group's name is
//   fixed, so the caption is announced once, as the table's.
// - core.table-stacked: one block per row, each cell as "Column: value",
//   for narrow panes and long text. ARIA table roles on divs; the column
//   headers are visually hidden, and the visible "Column:" label in each
//   cell is hidden from assistive technology, so a header is announced
//   once, as a header.
import type { ReactNode } from "react";
import type { ViewProps } from "../views";

/** At most this many columns and rows show; extra columns and cells are dropped. */
export const TABLE_MAX_COLUMNS = 12;
export const TABLE_MAX_ROWS = 200;

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

interface TableData {
  columns: string[];
  /** Exactly one cell per column: a short row is padded with empty cells. */
  rows: string[][];
  caption: string;
  footer: unknown;
}

function tableOf(props: Record<string, unknown>): TableData {
  const columns = listOf(props.columns).slice(0, TABLE_MAX_COLUMNS).map(textOf);
  const rows = listOf(props.rows)
    .slice(0, TABLE_MAX_ROWS)
    .map((row) => {
      const cells = listOf(row);
      return columns.map((_, j) => textOf(cells[j]));
    });
  return { columns, rows, caption: textOf(props.caption), footer: props.footer };
}

function Footer({ footer, renderNode }: { footer: unknown; renderNode: ViewProps["renderNode"] }): ReactNode {
  if (footer === undefined || footer === null) return null;
  return <div data-gnx-table-footer="">{renderNode(footer)}</div>;
}

export function TableView({ props, renderNode }: ViewProps) {
  const { columns, rows, caption, footer } = tableOf(props);
  return (
    <div data-gnx-fence-view="core.table" className="flex flex-col gap-2">
      <div role="group" aria-label="Scrollable table" tabIndex={0} className="overflow-x-auto rounded-md border border-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
        <table className="w-full border-collapse text-left text-sm">
          {caption === "" ? null : <caption className="px-3 pt-2 pb-1 text-left text-sm font-semibold">{caption}</caption>}
          <thead>
            <tr className="border-b border-border">
              {columns.map((column, j) => (
                <th key={j} scope="col" className="px-3 py-1.5 text-xs font-medium whitespace-nowrap text-muted-foreground">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              <tr key={i} className="border-b border-border last:border-b-0">
                {row.map((cell, j) => (
                  <td key={j} className="px-3 py-1.5 align-top">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Footer footer={footer} renderNode={renderNode} />
    </div>
  );
}

export function StackedTableView({ props, renderNode }: ViewProps) {
  const { columns, rows, caption, footer } = tableOf(props);
  return (
    <div data-gnx-fence-view="core.table-stacked" className="flex flex-col gap-2">
      <div role="table" aria-label={caption === "" ? undefined : caption} className="flex flex-col gap-2">
        {caption === "" ? null : (
          <p aria-hidden="true" className="text-sm font-semibold">
            {caption}
          </p>
        )}
        <div role="rowgroup" className="sr-only">
          <div role="row">
            {columns.map((column, j) => (
              <span key={j} role="columnheader">
                {column}
              </span>
            ))}
          </div>
        </div>
        <div role="rowgroup" className="flex flex-col gap-2">
          {rows.map((row, i) => (
            <div key={i} role="row" className="flex flex-col gap-0.5 rounded-md border border-border px-3 py-2 text-sm">
              {row.map((cell, j) => (
                <div key={j} role="cell" className="break-words">
                  <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">
                    {`${columns[j]}: `}
                  </span>
                  {cell}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
      <Footer footer={footer} renderNode={renderNode} />
    </div>
  );
}
