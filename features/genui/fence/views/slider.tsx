// The interactive Slider: a labelled native range paired with a labelled
// text field for exact entry, which is also the visible readout. App side.
//
// - Its value is a $variable's (a reactive prop, written through
//   useStateField) or, for a literal value, the node's own state
//   (useFenceState, a number, so it persists).
// - Clamp and snap are display only: a kept or default value outside the
//   range or off step is shown at the nearest allowed value but never
//   written back. Every write is snapped (snapToStep).
// - Keys on the range: arrows move one step, Home and End go to min and max;
//   Page Up and Down are the browser's.
// - Exact entry: typing is a local draft that is never state; Enter or blur
//   commits a valid value once, Escape restores, and an invalid value keeps
//   the last valid one and says why beside the field. Moving this Slider's
//   own range drops the draft and the note; another control moving the
//   variable keeps them.
// - A commit (pointer release, keyup after repeats, exact entry) is reported
//   to the fence (CommitContext), which announces the results.
// - Disabled while the fence streams: a change there would be dropped.
// - A bad range (min not below max, a step that is not positive) throws, so
//   the node shows that it could not be shown.
import { isReactiveAssign, type ReactiveAssign } from "@openuidev/lang-core";
import { useIsStreaming, useStateField } from "@openuidev/react-lang";
import { useContext, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { CommitContext, StateFallbackContext, useFenceState } from "../fence-state";
import { formatNumber, pageLocale, parseNumber, snapToStep } from "../numbers";
import { cn } from "../../../../lib/utils";
import { ACCENT, CONTROL_BORDER, GAP, lookAttribute, valueOf } from "../look";
import type { ViewProps } from "../views";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** Keys that change the range's value, by what they do. */
const STEP_KEYS: Readonly<Record<string, "up" | "down" | "min" | "max" | "browser">> = {
  ArrowUp: "up",
  ArrowRight: "up",
  ArrowDown: "down",
  ArrowLeft: "down",
  Home: "min",
  End: "max",
  PageUp: "browser",
  PageDown: "browser",
};

interface Range {
  min: number;
  max: number;
  step: number;
}

function rangeOf(props: Record<string, unknown>): Range {
  const { min, max } = props;
  const step = props.step === undefined || props.step === null ? 1 : props.step;
  if (!finite(min) || !finite(max) || !finite(step) || min >= max || step <= 0) {
    throw new Error("The slider's range is not a range: min must be below max, and step above 0.");
  }
  return { min, max, step };
}

/** The value on the range's grid and within it. */
function allowed(value: number, { min, max, step }: Range): number {
  const clamped = Math.min(max, Math.max(min, value));
  let snapped = snapToStep(clamped, min, step).value;
  if (snapped > max) snapped = snapToStep(snapped - step, min, step).value;
  return snapped;
}

export function SliderView({ props, look }: ViewProps) {
  const range = rangeOf(props);
  const label = textOf(props.label);
  const streaming = useIsStreaming();
  const commit = useContext(CommitContext);
  const fallback = useContext(StateFallbackContext);
  const bound = isReactiveAssign(props.value) ? (props.value as ReactiveAssign) : null;
  const field = useStateField("value", props.value);
  const [local, setLocal] = useFenceState<number | null>(finite(props.value) ? props.value : null, { persist: true });

  const raw = bound !== null ? (field.value ?? fallback?.(bound.target)) : local;
  const shown = finite(raw) ? allowed(raw, range) : range.min;
  const write = (next: number) => {
    const value = allowed(next, range);
    if (bound !== null) field.setValue(value);
    else setLocal(value);
  };
  // The exact field's draft and its note. Another control moving the variable
  // keeps them; this Slider's own range moving drops them.
  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const move = (next: number) => {
    setDraft(null);
    setProblem(null);
    write(next);
  };

  // A pointer or touch release is the native change event (React's onChange is input).
  const rangeRef = useRef<HTMLInputElement>(null);
  const keysDown = useRef(new Set<string>());
  const latestCommit = useRef(commit);
  latestCommit.current = commit;
  useEffect(() => {
    const input = rangeRef.current;
    if (input === null) return undefined;
    const onChange = () => {
      if (keysDown.current.size === 0) latestCommit.current();
    };
    input.addEventListener("change", onChange);
    return () => input.removeEventListener("change", onChange);
  }, []);

  const onRangeKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const action = STEP_KEYS[event.key];
    if (action === undefined) return;
    keysDown.current.add(event.key);
    if (action === "browser") return;
    event.preventDefault();
    if (action === "min") move(range.min);
    else if (action === "max") move(range.max);
    else move(shown + (action === "up" ? range.step : -range.step));
  };
  const onRangeKeyUp = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!keysDown.current.delete(event.key)) return;
    if (keysDown.current.size === 0) commit();
  };

  // Exact entry.
  const locale = pageLocale();
  const fieldText = draft ?? formatNumber(shown, locale);
  const tryCommit = () => {
    if (draft === null) return;
    const parsed = parseNumber(draft, locale);
    const snapped = parsed === null ? null : snapToStep(parsed, range.min, range.step);
    if (parsed === null || snapped === null || !snapped.onStep || parsed < range.min || parsed > range.max) {
      setProblem(
        `Enter a number from ${formatNumber(range.min, locale)} to ${formatNumber(range.max, locale)}` +
          (range.step === 1 && Number.isInteger(range.min) ? ", a whole number." : `, in steps of ${formatNumber(range.step, locale)}.`),
      );
      return;
    }
    setDraft(null);
    setProblem(null);
    write(snapped.value);
    commit();
  };
  const onFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      tryCommit();
    } else if (event.key === "Escape" && (draft !== null || problem !== null)) {
      event.preventDefault();
      setDraft(null);
      setProblem(null);
    }
  };

  const id = useId();
  const noteId = `${id}-note`;
  return (
    <div data-gnx-fence-view="interactive.slider" data-gnx-look={lookAttribute(look)} className="flex flex-col gap-1">
      <label htmlFor={`${id}-range`} className="text-sm font-medium">
        {label}
      </label>
      <div className={cn("flex flex-wrap items-center", GAP[valueOf(look, "density")])}>
        <input
          ref={rangeRef}
          id={`${id}-range`}
          type="range"
          className={cn("min-w-32 flex-1", ACCENT[valueOf(look, "accent")])}
          min={range.min}
          max={range.max}
          step={range.step}
          value={shown}
          disabled={streaming}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            if (Number.isFinite(next)) move(next);
          }}
          onKeyDown={onRangeKeyDown}
          onKeyUp={onRangeKeyUp}
          onBlur={() => keysDown.current.clear()}
        />
        <input
          type="text"
          inputMode="decimal"
          aria-label={`${label}, exact value`}
          aria-invalid={problem === null ? undefined : true}
          aria-describedby={problem === null ? undefined : noteId}
          className={cn("w-24 rounded-md border border-input bg-background px-2 py-1 text-sm tabular-nums", CONTROL_BORDER[valueOf(look, "border")])}
          value={fieldText}
          disabled={streaming}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setProblem(null);
          }}
          onKeyDown={onFieldKeyDown}
          onBlur={tryCommit}
        />
      </div>
      {problem === null ? null : (
        <p id={noteId} className="text-xs text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}
