// The Theme view's local preview: a New thread, Chat or Component sample
// drawn with BB's variables and the settings in use. Choosing a mode puts
// BB's own `light` or `dark` class on the sample alone, so the active theme's
// palette for that mode applies inside it (theme CSS declares its variables on
// those classes) while the page, the saved selection and BB's mode stay as
// they are. Nothing here writes.
//
// This relies on the theme declaring both blocks, as this plugin's theme
// template requires. A palette that defines its colours only on `:root`, with
// no `.light` block, previews BB's default light colours under Light on a dark
// page: BB's own `:root,.light` rule matches the sample's class directly.
import { useId, useState } from "react";

type Sample = "new-thread" | "chat" | "component";
type Mode = "current" | "light" | "dark";

const SAMPLES: ReadonlyArray<{ id: Sample; label: string }> = [
  { id: "new-thread", label: "New thread" },
  { id: "chat", label: "Chat" },
  { id: "component", label: "Component" },
];

const DENSITY_PADDING: Record<string, string> = { compact: "p-2 gap-1", comfortable: "p-3 gap-2", roomy: "p-4 gap-3" };
const BORDER: Record<string, string> = { none: "border-transparent", subtle: "border-border/60", strong: "border-border" };

export function Preview({ values }: { values: Readonly<Record<string, unknown>> }) {
  const ids = useId();
  const [sample, setSample] = useState<Sample>("new-thread");
  const [mode, setMode] = useState<Mode>("current");
  const glass = typeof values["background.glass"] === "number" ? (values["background.glass"] as number) : 0;
  const codeChips = values["chat.codeChips"] !== false && values["chat.enabled"] !== false;
  const density = String(values["genui.style.density"] ?? "comfortable");
  const border = String(values["genui.style.border"] ?? "subtle");

  return (
    <section aria-labelledby={`${ids}-title`} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <h4 id={`${ids}-title`} className="text-sm font-medium text-foreground">
          Preview
        </h4>
        <fieldset className="flex flex-wrap gap-1">
          <legend className="sr-only">Preview sample</legend>
          {SAMPLES.map((entry) => (
            <label
              key={entry.id}
              className="flex cursor-pointer items-center gap-1.5 rounded-md border border-input px-2 py-1 text-xs text-foreground has-[:checked]:bg-state-active has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-ring"
            >
              <input type="radio" name={`${ids}-sample`} value={entry.id} checked={sample === entry.id} onChange={() => setSample(entry.id)} className="sr-only" />
              {entry.label}
            </label>
          ))}
        </fieldset>
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Mode
          <select
            value={mode}
            onChange={(event) => setMode(event.target.value as Mode)}
            className="h-7 rounded-md border border-input bg-transparent px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <option value="current">Current mode</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
      </div>
      <div
        data-gnx-preview={sample}
        className={`${mode === "current" ? "" : `${mode} `}rounded-md border border-border bg-background p-3 text-sm text-foreground`}
        style={mode === "current" ? undefined : { colorScheme: mode }}
      >
        {sample === "new-thread" ? (
          <div className="flex flex-col gap-2">
            <p className="text-muted-foreground">What should we work on?</p>
            <div
              className="rounded-lg border border-border p-3 text-muted-foreground"
              style={{ backgroundColor: `color-mix(in oklab, var(--background) ${Math.round((1 - glass) * 100)}%, transparent)` }}
            >
              Ask anything…
            </div>
          </div>
        ) : sample === "chat" ? (
          <div className="flex flex-col gap-2">
            <p className="self-end rounded-lg bg-secondary px-3 py-1.5 text-secondary-foreground">Can you run the tests?</p>
            <p>
              Running{" "}
              <code className={codeChips ? "rounded border border-border px-1 font-mono text-xs" : "font-mono text-xs"}>npm test</code> now.
            </p>
            <p className="text-xs text-muted-foreground">Ran 1 command</p>
          </div>
        ) : (
          <div className={`flex flex-col rounded-md border bg-card text-card-foreground ${DENSITY_PADDING[density] ?? DENSITY_PADDING.comfortable} ${BORDER[border] ?? BORDER.subtle}`}>
            <p className="font-medium">Test results</p>
            <p className="text-muted-foreground">42 passed · 0 failed</p>
            <button type="button" className="self-start rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
              Open report
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
