// The interactive Metric: a label and a formatted number, as plain text,
// updated on every change. App side. It is not a live region: the fence's
// status region speaks a settled result after a commit, from the text this
// view leaves in data-gnx-announce ("label, value", or "label, no value"
// for Infinity or NaN).
import { formatNumber, pageLocale } from "../numbers";
import type { ViewProps } from "../views";

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

export function MetricView({ props }: ViewProps) {
  const label = textOf(props.label);
  const unit = textOf(props.unit);
  const value = typeof props.value === "number" ? props.value : Number.NaN;
  const text = formatNumber(value, pageLocale(), unit === "" ? undefined : unit);
  const announce = `${label}, ${Number.isFinite(value) ? text : "no value"}`;
  return (
    <div data-gnx-fence-view="interactive.metric" data-gnx-announce={announce} className="flex flex-col">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-2xl font-semibold tabular-nums">{text}</span>
    </div>
  );
}
