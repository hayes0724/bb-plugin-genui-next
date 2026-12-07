// The native views of the core pack, the interactive pack's (in views/),
// and the stand-in for a component that is not callable. App side.
//
// Views are total over partial props: while a fence streams, any prop may be
// missing, empty or of the wrong type, and a view renders what it has
// (the Slider throws on a range that is not one, and its node says so). They
// use only div, section, header, h3, p, span, ul, li, the Slider's label and
// inputs, the Button's button, and Table's grid's table, caption, thead,
// tbody, tr, th and td (views/table.tsx), with class, role, aria-*, data-*,
// the inputs' own attributes, a button's type and disabled, th's scope, and
// the grid scroller's tabindex. The fence adds one id, on the card's status
// line. A prop value only ever becomes text, so a
// URL or markup in a prop is harmless text; no view writes a URL-bearing
// attribute or a style.
import type { ComponentType, ReactNode } from "react";
import { ButtonView } from "./views/button";
import { MetricView } from "./views/metric";
import { SliderView } from "./views/slider";
import { StackedTableView, TableView } from "./views/table";

export interface ViewProps {
  props: Record<string, unknown>;
  renderNode: (value: unknown) => ReactNode;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function CardView({ props, renderNode }: ViewProps) {
  const children = listOf(props.children);
  return (
    <section data-gnx-fence-view="core.card" className="rounded-lg border border-border bg-card p-3 text-card-foreground">
      <header>
        <h3 className="text-sm font-semibold">{textOf(props.title)}</h3>
      </header>
      {children.length > 0 ? <div className="mt-2 flex flex-col gap-2">{children.map((child, i) => <div key={i}>{renderNode(child)}</div>)}</div> : null}
    </section>
  );
}

function StackView({ props, renderNode }: ViewProps) {
  const horizontal = props.direction === "horizontal";
  return (
    <div data-gnx-fence-view="core.stack" data-direction={horizontal ? "horizontal" : "vertical"} className={horizontal ? "flex flex-row flex-wrap gap-2" : "flex flex-col gap-2"}>
      {listOf(props.children).map((child, i) => (
        <div key={i}>{renderNode(child)}</div>
      ))}
    </div>
  );
}

function TextView({ props }: ViewProps) {
  return (
    <p data-gnx-fence-view="core.text" className="text-sm leading-relaxed">
      {textOf(props.value)}
    </p>
  );
}

/**
 * Native views by renderer key. A key the engine ships with no view here is
 * treated as unavailable. Mutable only so tests can add a failing view.
 */
export const FENCE_VIEWS: Record<string, ComponentType<ViewProps>> = {
  "core.card": CardView,
  "core.stack": StackView,
  "core.text": TextView,
  "interactive.slider": SliderView,
  "interactive.metric": MetricView,
  "interactive.button": ButtonView,
  "core.table": TableView,
  "core.table-stacked": StackedTableView,
};

/** Where a component that is not callable would be: why it is not shown. */
export function StandIn({ note }: { note: string }) {
  return (
    <p role="note" data-gnx-fence-stand-in="" className="rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground">
      {note}
    </p>
  );
}
