// A radio group of segments with roving focus, shared by the editors: the
// checked choice is the group's one tab stop. The arrow keys move to the next
// or previous choice and select it, wrapping as native radios do; Home and End
// jump to the first and last choice (native radios do not handle them). Each
// choice shows BB's focus ring. (Native radios would need BB's stylesheet to
// ship a peer focus utility for the drawn segment; it ships the focus ring on
// the button itself.)
import { cn } from "../../lib/utils";

/**
 * The choice a key moves to in a radio group of `count` (the arrow keys wrap,
 * as native radios do; Home and End go to the ends), or null for a key the
 * group does not use.
 */
export function nextChoice(key: string, index: number, count: number): number | null {
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export interface RadioGroupProps<T extends string> {
  /** The group's accessible name. */
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  /** Called with a newly selected choice: a click, or a key that moves to another choice. */
  onChange: (value: T) => void;
  /** Ids of the elements that describe the group (a hint, a note), space-separated. */
  describedBy?: string;
}

export function RadioGroup<T extends string>({ label, value, options, onChange, describedBy }: RadioGroupProps<T>) {
  return (
    <div role="radiogroup" aria-label={label} aria-describedby={describedBy} className="inline-flex w-fit rounded-md border border-border p-0.5">
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          tabIndex={option.value === value ? 0 : -1}
          onClick={() => onChange(option.value)}
          onKeyDown={(event) => {
            const next = nextChoice(event.key, index, options.length);
            if (next === null) return;
            event.preventDefault();
            if (options[next]!.value !== value) onChange(options[next]!.value);
            (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
          }}
          className={cn(
            "cursor-pointer rounded px-3 py-1 text-xs font-medium transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
            option.value === value ? "bg-foreground text-background" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
