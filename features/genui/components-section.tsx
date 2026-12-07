// Settings → Generative UI → Components: the global component library
// manager. App side.
//
// - One read, `genui.manager`, kept current on `appearance:changed`. Totals
//   come from it and never from the rows shown, so a filter cannot change
//   "100 installed · 80 active"; the filtered count is its own line.
// - Every write previews first and commits that preview's token, through the
//   CLI's own write cores (`genui.selection`, `genui.library.remove`) or the
//   import and Custom writers. A change that would leave dependants unable to
//   work is offered once, as one write that turns them off too, or not at all.
// - Confirmations are inline panels under the row that asked. Focus moves
//   into the panel and returns to the asking control, or the nearest control
//   that survived, when it closes.
// - Previews draw with the real renderer and keep nothing (component-preview).
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Input } from "../../components/ui/input";
import { RadioGroup } from "../../components/ui/radio-group";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import { ComponentPreview, IssueList } from "./component-preview";
import type { ComponentRow, DetailsAnswer, LibraryRow, ManagerAnswer } from "./manager";
import { countText, filterRows, isFiltered, NO_FILTERS, ORIGIN_LABELS, STATUS_LABELS, statusText, TYPE_LABELS, type Filters } from "./manager-model";
import type { Intent, WriteResult } from "./manager-rpc";
import type { rpcContract } from "./server";

const source = createSyncedSource<ManagerAnswer>();

const SELECT = "h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const listed = (names: readonly string[]) => names.join(", ");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

/** Moves focus to the first of `ids` still in the document, after the next paint. */
function focusFirst(ids: readonly string[]) {
  requestAnimationFrame(() => {
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el !== null && !(el as HTMLButtonElement).disabled) return el.focus();
    }
  });
}

/** An inline panel under the control that asked; focus moves to its heading, and back on close. */
function Panel({ title, children, onClose, tone = "default" }: { title: string; children: ReactNode; onClose: () => void; tone?: "default" | "warn" }) {
  const heading = useRef<HTMLParagraphElement>(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <div
      role="group"
      aria-label={title}
      data-gnx-manager-panel=""
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        }
      }}
      className={`mt-2 flex flex-col gap-2 rounded-md border p-3 ${tone === "warn" ? "border-destructive/50" : "border-border"}`}
    >
      <p ref={heading} tabIndex={-1} className="text-sm font-medium text-foreground focus-visible:outline-none">
        {title}
      </p>
      {children}
    </div>
  );
}

function NameList({ names }: { names: readonly string[] }) {
  return (
    <ul className="flex max-h-40 flex-col gap-0.5 overflow-y-auto text-sm">
      {names.map((name) => (
        <li key={name}>
          <code className="text-xs">{name}</code>
        </li>
      ))}
    </ul>
  );
}

/** A selection write's preview, as shown in a panel. */
interface Shown {
  intent: Intent;
  value: Record<string, unknown>;
}
const effect = (value: Record<string, unknown>) => (value.preview ?? { gained: [], lost: [], rebound: [] }) as { gained: string[]; lost: string[]; rebound: string[] };

type PanelState =
  | { kind: "selection"; at: string; title: string; shown: Shown; verb: "Turn on" | "Turn off" | "Apply" }
  | { kind: "refused"; at: string; title: string; message: string }
  | { kind: "swap"; at: string; from: string }
  | { kind: "remove"; at: string; library: LibraryRow; value: Record<string, unknown> | null; refusal: string | null }
  | { kind: "add" | "custom"; at: string }
  | { kind: "edit"; at: string; editing: Editing; definition: string };

export function ComponentsSection() {
  const rpc = useRpc<typeof rpcContract>();
  const ids = useId();
  const [answer, setAnswer] = useState<ManagerAnswer | null>(null);
  const [failed, setFailed] = useState(false);
  useSyncedRead({
    source,
    channel: APPEARANCE_CHANGED_CHANNEL,
    read: () => rpc.call("genui.manager", null) as Promise<ManagerAnswer>,
    apply: (next) => {
      setAnswer(next);
      setFailed(false);
    },
    fail: () => setFailed(true),
  });

  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [panel, setPanel] = useState<PanelState | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const rows = useMemo(() => (answer === null ? [] : filterRows(answer.components, filters)), [answer, filters]);
  // Selection applies to the shown matches only: hidden rows drop out of it.
  useEffect(() => {
    const shown = new Set(rows.map((r) => r.id));
    setSelected((now) => (now.size === 0 || [...now].every((id) => shown.has(id)) ? now : new Set([...now].filter((id) => shown.has(id)))));
  }, [rows]);

  const close = useCallback((back: readonly string[]) => {
    setPanel(null);
    focusFirst(back);
  }, []);

  // After a batch, focus goes back to its trigger. The re-read that follows
  // can hide the rows it changed, so the trigger goes or is disabled: until
  // the list has settled, focus that is lost that way moves to a control
  // that always stays (the Status filter, then Search).
  const settle = useRef<{ after: number; back: readonly string[] } | null>(null);
  useLayoutEffect(() => {
    const armed = settle.current;
    if (armed === null || answer === null) return;
    const active = document.activeElement as HTMLElement | null;
    if (active === null || active === document.body || !active.isConnected || (active as HTMLButtonElement).disabled === true) {
      settle.current = null;
      focusFirst(armed.back);
      return;
    }
    const kept = [...selected].every((id) => rows.some((row) => row.id === id));
    if (answer.seq !== armed.after && kept) settle.current = null;
  });

  /** Previews `intent`; opens a panel to confirm, or commits at once when `direct` and nothing else is affected. */
  const select = async (intent: Intent, at: string, title: string, verb: "Turn on" | "Turn off" | "Apply", direct: boolean) => {
    setBusy(true);
    setNote(null);
    try {
      let shown = (await rpc.call("genui.selection", { intent, preview: true })) as WriteResult;
      let confirmIntent = intent;
      if (!shown.ok && shown.code === "broken_dependants") {
        // Offer the one change that turns the dependants off too.
        confirmIntent = { ...intent, disableDependants: true } as Intent;
        shown = (await rpc.call("genui.selection", { intent: confirmIntent, preview: true })) as WriteResult;
        direct = false;
      }
      if (!shown.ok) return setPanel({ kind: "refused", at, title, message: shown.message });
      if (shown.value.changed === false && shown.value.reason !== undefined) return setNote(String(shown.value.reason));
      if (direct) return void (await commit(confirmIntent, String(shown.value.token), at));
      setPanel({ kind: "selection", at, title, shown: { intent: confirmIntent, value: shown.value }, verb });
    } finally {
      setBusy(false);
    }
  };

  const commit = async (intent: Intent, token: string, at: string) => {
    setBusy(true);
    try {
      const done = (await rpc.call("genui.selection", { intent, preview: false, expect: token })) as WriteResult;
      if (!done.ok) {
        setPanel({ kind: "refused", at, title: "Not changed", message: `${done.message}${done.hint === undefined ? "" : ` ${done.hint}`}` });
        return;
      }
      // The selection stays, so its trigger stays enabled and takes focus back,
      // unless the re-read hides what it changed (see `settle`).
      const lasting = [`${ids}-status`, `${ids}-search`];
      close([at, ...lasting]);
      const after = answer?.seq ?? -1;
      requestAnimationFrame(() => (settle.current = { after, back: lasting }));
    } finally {
      setBusy(false);
    }
  };

  if (failed && answer === null) return <Shell ids={ids} totals={null}><p className="text-sm text-muted-foreground">Couldn’t load the components.</p></Shell>;
  if (answer === null) return <Shell ids={ids} totals={null}><p className="text-sm text-muted-foreground" aria-busy="true">Loading components…</p></Shell>;

  const filtered = isFiltered(filters);
  const allShown = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const set = (patch: Partial<Filters>) => setFilters((now) => ({ ...now, ...patch }));
  const libraryAt = (id: string) => `${ids}-lib-${id}`;
  const rowAt = (id: string) => `${ids}-row-${id}`;
  const custom = answer.libraries.find((l) => l.origin === "custom") ?? null;

  return (
    <Shell ids={ids} totals={answer.totals}>
      {/* Libraries */}
      <div className="flex flex-col gap-1">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Libraries</h4>
        {answer.libraries.length === 0 ? (
          <p className="text-sm text-muted-foreground">No libraries installed.</p>
        ) : (
          <ul aria-label="Libraries" className="flex flex-col divide-y divide-border/60">
            {answer.libraries.map((library) => (
              <li key={library.id} className="flex flex-col py-2">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Checkbox
                    id={libraryAt(library.id)}
                    checked={library.on}
                    disabled={busy}
                    aria-describedby={`${libraryAt(library.id)}-info`}
                    onCheckedChange={(next) =>
                      void select(
                        next === true ? { kind: "enable", packs: [library.id] } : { kind: "disable", packs: [library.id] },
                        libraryAt(library.id),
                        `${next === true ? "Turn on" : "Turn off"} ${library.name}`,
                        next === true ? "Turn on" : "Turn off",
                        true,
                      )
                    }
                  />
                  <label htmlFor={libraryAt(library.id)} className="cursor-pointer text-sm font-medium text-foreground">
                    {library.name}
                  </label>
                  <span id={`${libraryAt(library.id)}-info`} className="text-xs text-muted-foreground">
                    <code>{library.id}</code> v{library.version} · {library.active} / {library.installed} active
                    {library.available ? "" : ` · Unavailable: ${library.reason}`}
                  </span>
                  <span className="ml-auto flex gap-1">
                    <Button id={`${libraryAt(library.id)}-swap`} variant="ghost" size="sm" disabled={busy || !library.on} onClick={() => setPanel({ kind: "swap", at: `${libraryAt(library.id)}-swap`, from: library.id })}>
                      Swap…
                    </Button>
                    <Button
                      id={`${libraryAt(library.id)}-remove`}
                      variant="ghost"
                      size="sm"
                      disabled={busy || !library.removable}
                      aria-describedby={library.removable ? undefined : `${libraryAt(library.id)}-builtin`}
                      onClick={() => void previewRemove(rpc, library, `${libraryAt(library.id)}-remove`, setPanel)}
                    >
                      Remove…
                    </Button>
                    {library.removable ? null : (
                      <span id={`${libraryAt(library.id)}-builtin`} className="sr-only">
                        Built in: it can be turned off, not removed.
                      </span>
                    )}
                  </span>
                </div>
                {panel !== null && "at" in panel && panel.at.startsWith(libraryAt(library.id)) ? (
                  <PanelFor panel={panel} answer={answer} busy={busy} onClose={(back) => close(back)} onCommit={commit} onSelect={select} rpc={rpc} fallback={[libraryAt(library.id), `${ids}-search`]} />
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <Button id={`${ids}-add`} variant="outline" size="sm" onClick={() => setPanel({ kind: "add", at: `${ids}-add` })}>
            Add library…
          </Button>
          <Button id={`${ids}-custom`} variant="outline" size="sm" onClick={() => setPanel({ kind: "custom", at: `${ids}-custom` })}>
            Add custom component…
          </Button>
        </div>
        {panel?.kind === "add" ? <AddLibrary rpc={rpc} onClose={() => close([`${ids}-add`])} /> : null}
        {panel?.kind === "custom" ? <CustomEditor rpc={rpc} expected={custom?.revision ?? null} onClose={() => close([`${ids}-custom`])} /> : null}
      </div>

      {/* Search and filters */}
      <div role="search" aria-label="Components" className="flex flex-col gap-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Search
          <Input id={`${ids}-search`} type="search" value={filters.query} placeholder="Name, ID or purpose" onChange={(event) => set({ query: event.target.value })} />
        </label>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <FilterSelect label="Library" value={filters.library} onChange={(library) => set({ library })} options={[["all", "All"], ...answer.libraries.map((l): [string, string] => [l.id, l.name])]} />
          <FilterSelect label="Type" value={filters.type} onChange={(type) => set({ type: type as Filters["type"] })} options={[["all", "All"], ["native", TYPE_LABELS.native], ["recipe", TYPE_LABELS.recipe]]} />
          <FilterSelect label="Origin" value={filters.origin} onChange={(origin) => set({ origin: origin as Filters["origin"] })} options={[["all", "All"], ...Object.entries(ORIGIN_LABELS)]} />
          <FilterSelect id={`${ids}-status`} label="Status" value={filters.status} onChange={(status) => set({ status: status as Filters["status"] })} options={Object.entries(STATUS_LABELS)} />
        </div>
        <div className="flex items-center gap-2">
          <Checkbox id={`${ids}-overridden`} checked={filters.overridden} onCheckedChange={(next) => set({ overridden: next === true })} />
          <label htmlFor={`${ids}-overridden`} className="cursor-pointer text-sm text-foreground">
            Overridden only
          </label>
        </div>
      </div>

      {/* Results */}
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-xs text-muted-foreground">
            {filtered ? `Showing ${rows.length} of ${answer.totals.installed}` : `Showing all ${answer.totals.installed}`}
          </p>
          {filtered ? (
            <Button variant="link" size="sm" className="h-auto px-0" onClick={() => setFilters(NO_FILTERS)}>
              Clear filters
            </Button>
          ) : null}
        </div>
        {note === null ? null : <p className="text-sm text-muted-foreground">{note}</p>}
        {rows.length === 0 ? (
          <div className="flex flex-col items-start gap-1 py-2">
            <p className="text-sm text-muted-foreground">No components match.</p>
            {filtered ? (
              <Button variant="outline" size="sm" onClick={() => setFilters(NO_FILTERS)}>
                Clear filters
              </Button>
            ) : null}
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 py-1">
              <Checkbox
                id={`${ids}-all`}
                checked={allShown}
                onCheckedChange={(next) => setSelected(next === true ? new Set(rows.map((r) => r.id)) : new Set())}
              />
              <label htmlFor={`${ids}-all`} className="cursor-pointer text-sm text-foreground">
                Select all {rows.length} shown
              </label>
              <span className="ml-auto flex gap-1">
                <Button
                  id={`${ids}-batch-on`}
                  variant="outline"
                  size="sm"
                  disabled={busy || selected.size === 0}
                  onClick={() => void select({ kind: "components", ids: [...selected], on: true }, `${ids}-batch-on`, countText("Turn on", selected.size), "Turn on", false)}
                >
                  Turn on selected
                </Button>
                <Button
                  id={`${ids}-batch-off`}
                  variant="outline"
                  size="sm"
                  disabled={busy || selected.size === 0}
                  onClick={() => void select({ kind: "components", ids: [...selected], on: false }, `${ids}-batch-off`, countText("Turn off", selected.size), "Turn off", false)}
                >
                  Turn off selected
                </Button>
              </span>
            </div>
            {panel !== null && "at" in panel && panel.at.startsWith(`${ids}-batch`) ? (
              <PanelFor panel={panel} answer={answer} busy={busy} onClose={(back) => close(back)} onCommit={commit} onSelect={select} rpc={rpc} fallback={[`${ids}-all`, `${ids}-search`]} />
            ) : null}
            <ul aria-label="Components" className="flex flex-col divide-y divide-border/60">
              {rows.map((row, i) => (
                <ComponentItem
                  key={row.id}
                  row={row}
                  at={rowAt(row.id)}
                  selected={selected.has(row.id)}
                  open={open.has(row.id)}
                  onSelect={(on) => setSelected((now) => (on ? new Set([...now, row.id]) : new Set([...now].filter((id) => id !== row.id))))}
                  onToggle={() => setOpen((now) => (now.has(row.id) ? new Set([...now].filter((id) => id !== row.id)) : new Set([...now, row.id])))}
                  rpc={rpc}
                  version={answer.seq}
                  busy={busy}
                  onBind={(implementation) => void select({ kind: "bind", id: row.id, implementation }, `${rowAt(row.id)}-binding`, `Use ${implementation} for ${row.alias}`, "Apply", true)}
                  panel={panel !== null && "at" in panel && panel.at.startsWith(rowAt(row.id)) ? panel : null}
                  renderPanel={(p) => (
                    <PanelFor panel={p} answer={answer} busy={busy} onClose={(back) => close(back)} onCommit={commit} onSelect={select} rpc={rpc} fallback={[rowAt(rows[i + 1]?.id ?? rows[i - 1]?.id ?? ""), `${ids}-search`]} />
                  )}
                  onRemove={() => void previewRemoveDefinition(rpc, row, custom?.revision ?? null, `${rowAt(row.id)}-remove`, setPanel)}
                  onEdit={(definition) => setPanel({ kind: "edit", at: `${rowAt(row.id)}-edit`, editing: editingOf(row), definition })}
                />
              ))}
            </ul>
          </>
        )}
      </div>
    </Shell>
  );
}

/** The section's heading; the chat stand-in's hint names it (fence/vocabulary.ts HINTS). */
export const COMPONENTS_HEADING = "Components";

function Shell({ ids, totals, children }: { ids: string; totals: ManagerAnswer["totals"] | null; children: ReactNode }) {
  return (
    <section aria-labelledby={`${ids}-heading`} data-gnx-components="" className="flex flex-col gap-4 border-t border-border pt-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h3 id={`${ids}-heading`} className="text-sm font-semibold text-foreground">
          {COMPONENTS_HEADING}
        </h3>
        {totals === null ? null : (
          <p data-gnx-totals="" className="text-sm text-muted-foreground">
            {totals.installed} installed · {totals.active} active
          </p>
        )}
      </div>
      {children}
    </section>
  );
}

function FilterSelect({ id, label, value, options, onChange }: { id?: string; label: string; value: string; options: ReadonlyArray<readonly [string, string]>; onChange: (value: string) => void }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <select id={id} value={value} onChange={(event) => onChange(event.target.value)} className={SELECT}>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function ComponentItem(props: {
  row: ComponentRow;
  at: string;
  selected: boolean;
  open: boolean;
  busy: boolean;
  rpc: Rpc;
  /** The manager snapshot's sequence: Details re-read and the preview redraws when it moves. */
  version: number;
  panel: PanelState | null;
  onSelect(on: boolean): void;
  onToggle(): void;
  onBind(implementation: string): void;
  onRemove(): void;
  onEdit(definition: string): void;
  renderPanel(panel: PanelState): ReactNode;
}) {
  const { row, at } = props;
  return (
    <li data-gnx-component={row.id} className="flex flex-col gap-1 py-2">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <Checkbox id={`${at}-select`} checked={props.selected} onCheckedChange={(next) => props.onSelect(next === true)} aria-label={`Select ${row.alias}`} className="mt-0.5" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">
            {row.library} / {row.alias}
          </span>
          <span className="text-xs text-muted-foreground">{row.purpose}</span>
          <span className="text-xs text-muted-foreground">
            <code>{row.id}</code> · {TYPE_LABELS[row.kind]} · {ORIGIN_LABELS[row.origin]} · <span data-gnx-status="">{statusText(row)}</span>
            {row.overridden ? " · Overridden" : ""}
          </span>
        </div>
        <Button id={`${at}-details`} variant="ghost" size="sm" aria-expanded={props.open} aria-controls={`${at}-panel`} onClick={props.onToggle}>
          Details
        </Button>
      </div>
      {props.panel === null ? null : props.renderPanel(props.panel)}
      {props.open ? (
        <div id={`${at}-panel`} className="ml-7 flex flex-col gap-3 rounded-md border border-border/60 p-3">
          <Details row={row} at={at} rpc={props.rpc} version={props.version} busy={props.busy} onBind={props.onBind} onRemove={props.onRemove} onEdit={props.onEdit} />
        </div>
      ) : null}
    </li>
  );
}

function Details({
  row,
  at,
  rpc,
  version,
  busy,
  onBind,
  onRemove,
  onEdit,
}: {
  row: ComponentRow;
  at: string;
  rpc: Rpc;
  version: number;
  busy: boolean;
  onBind(implementation: string): void;
  onRemove(): void;
  onEdit(definition: string): void;
}) {
  const [details, setDetails] = useState<DetailsAnswer | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    rpc.call("genui.manager.details", { id: row.id }).then(
      (next) => live && setDetails(next as DetailsAnswer | null),
      () => live && setDetails(null),
    );
    return () => {
      live = false;
    };
    // Any change the manager sees (a binding, a choice, style) re-reads them.
  }, [rpc, row.id, version]);
  if (details === undefined) return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (details === null) return <p className="text-sm text-muted-foreground">Couldn’t load its details.</p>;
  const usable = details.implementations.filter((i) => i.available);
  return (
    <>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">ID</dt>
        <dd>
          <code className="text-xs">{row.id}</code>
        </dd>
        <dt className="text-muted-foreground">State</dt>
        <dd>
          {statusText(row)}
          {row.reason === null ? "" : ` (${row.reason})`}
        </dd>
        <dt className="text-muted-foreground">Signature</dt>
        <dd>
          <code className="text-xs">{details.signature}</code>
        </dd>
        <dt className="text-muted-foreground">Implementation</dt>
        <dd>
          {usable.length > 1 ? (
            <select id={`${at}-binding`} aria-label={`${row.alias} implementation`} value={details.implementation} disabled={busy} onChange={(event) => onBind(event.target.value)} className={`${SELECT} w-auto`}>
              {usable.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.id} v{i.version}
                  {i.canonical ? " (canonical)" : ""}
                </option>
              ))}
            </select>
          ) : (
            `${details.implementation} v${details.implementations.find((i) => i.id === details.implementation)?.version ?? ""}`
          )}
        </dd>
        <dt className="text-muted-foreground">Needs</dt>
        <dd>{details.dependencies.length === 0 ? "Nothing" : listed(details.dependencies.map((d) => d.alias))}</dd>
        <dt className="text-muted-foreground">Needed by</dt>
        <dd>{details.dependants.length === 0 ? "Nothing" : listed(details.dependants.map((d) => d.alias))}</dd>
      </dl>
      <ComponentPreview target={{ id: row.id }} refresh={version} />
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">Definition</summary>
        <pre className="max-h-64 overflow-auto rounded-md bg-muted/40 p-2 text-xs">{details.source}</pre>
      </details>
      {row.origin === "custom" ? (
        <div className="flex gap-2">
          {details.definition === null ? null : (
            <Button id={`${at}-edit`} variant="ghost" size="sm" disabled={busy} onClick={() => onEdit(details.definition!)}>
              Edit…
            </Button>
          )}
          <Button id={`${at}-remove`} variant="ghost" size="sm" disabled={busy} onClick={onRemove}>
            Remove…
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** The panel for whatever is being confirmed. */
function PanelFor({
  panel,
  answer,
  busy,
  onClose,
  onCommit,
  onSelect,
  rpc,
  fallback,
}: {
  panel: PanelState;
  answer: ManagerAnswer;
  busy: boolean;
  onClose(back: readonly string[]): void;
  onCommit(intent: Intent, token: string, at: string): Promise<void>;
  onSelect(intent: Intent, at: string, title: string, verb: "Turn on" | "Turn off" | "Apply", direct: boolean): Promise<void>;
  rpc: Rpc;
  fallback: readonly string[];
}) {
  const back = [panel.at, ...fallback];
  const cancel = () => onClose(back);
  const alias = (id: string) => answer.components.find((c) => c.id === id)?.alias ?? id;
  switch (panel.kind) {
    case "edit":
      return (
        <CustomEditor
          rpc={rpc}
          expected={answer.libraries.find((l) => l.origin === "custom")?.revision ?? null}
          initial={panel.definition}
          editing={panel.editing}
          onClose={cancel}
        />
      );
    case "refused":
      return (
        <Panel title={panel.title} onClose={cancel} tone="warn">
          <p className="text-sm">{panel.message}</p>
          <div>
            <Button variant="outline" size="sm" onClick={cancel}>
              Close
            </Button>
          </div>
        </Panel>
      );
    case "selection": {
      const { gained, lost, rebound } = effect(panel.shown.value);
      const turnedOff = (panel.shown.value.turnedOff ?? []) as string[];
      const total = panel.verb === "Turn on" ? gained.length : lost.length;
      const title = turnedOff.length > 0 ? countText("Turn off", lost.length) : panel.title;
      return (
        <Panel title={title} onClose={cancel} tone={turnedOff.length > 0 ? "warn" : "default"}>
          {turnedOff.length > 0 ? (
            <p className="text-sm">
              {plural(turnedOff.length, "other component")} need{turnedOff.length === 1 ? "s" : ""} what this turns off, so {turnedOff.length === 1 ? "it turns" : "they turn"} off too.{" "}
              {lost.length - turnedOff.length === 1 ? "Turning the original component back on won’t turn its" : "Turning the original components back on won’t turn their"}{" "}
              {turnedOff.length === 1 ? "dependant" : "dependants"} back on.
            </p>
          ) : null}
          {gained.length > 0 ? <Effect label={`Become active (${gained.length})`} names={gained.map(alias)} /> : null}
          {lost.length > 0 ? <Effect label={`Become inactive (${lost.length})`} names={lost.map(alias)} /> : null}
          {rebound.length > 0 ? <Effect label={`Change implementation (${rebound.length})`} names={rebound.map(alias)} /> : null}
          {gained.length + lost.length + rebound.length === 0 ? <p className="text-sm text-muted-foreground">No component changes state.</p> : null}
          <div className="flex gap-2">
            <Button size="sm" disabled={busy} onClick={() => void onCommit(panel.shown.intent, String(panel.shown.value.token), panel.at)}>
              {panel.verb === "Apply" ? "Apply" : total > 0 ? countText(panel.verb, total) : panel.verb}
            </Button>
            <Button variant="outline" size="sm" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </Panel>
      );
    }
    case "swap": {
      const from = answer.libraries.find((l) => l.id === panel.from)!;
      const candidates = answer.libraries.filter((l) => !l.on);
      return (
        <Panel title={`Swap ${from.name} for another library`} onClose={cancel}>
          {candidates.length === 0 ? (
            <p className="text-sm text-muted-foreground">Every installed library is already on.</p>
          ) : (
            <SwapPicker candidates={candidates} busy={busy} onPreview={(to) => void onSelect({ kind: "swap", from: from.id, to }, panel.at, `Swap ${from.name} for ${to}`, "Apply", false)} />
          )}
          <div>
            <Button variant="outline" size="sm" onClick={cancel}>
              Cancel
            </Button>
          </div>
        </Panel>
      );
    }
    case "remove":
      return <RemovePanel panel={panel} rpc={rpc} busy={busy} onClose={onClose} back={back} alias={alias} onTurnOff={(at) => void onSelect({ kind: "disable", packs: [panel.library.id] }, at, `Turn off ${panel.library.name}`, "Turn off", false)} />;
    default:
      return null;
  }
}

function Effect({ label, names }: { label: string; names: readonly string[] }) {
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <NameList names={names} />
    </div>
  );
}

function SwapPicker({ candidates, busy, onPreview }: { candidates: readonly LibraryRow[]; busy: boolean; onPreview(to: string): void }) {
  const [to, setTo] = useState(candidates[0]!.id);
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">
        Replacement
        <select value={to} onChange={(event) => setTo(event.target.value)} className={`${SELECT} w-auto`}>
          {candidates.map((l) => (
            <option key={l.id} value={l.id}>
              {l.name}
              {l.available ? "" : " (unavailable)"}
            </option>
          ))}
        </select>
      </label>
      <Button size="sm" disabled={busy} onClick={() => onPreview(to)}>
        Preview swap
      </Button>
    </div>
  );
}

async function previewRemove(rpc: Rpc, library: LibraryRow, at: string, setPanel: (panel: PanelState) => void) {
  const shown = (await rpc.call("genui.library.remove", { packId: library.id, preview: true })) as WriteResult;
  setPanel({ kind: "remove", at, library, value: shown.ok ? shown.value : null, refusal: shown.ok ? null : shown.message });
}

async function previewRemoveDefinition(rpc: Rpc, row: ComponentRow, expected: number | null, at: string, setPanel: (panel: PanelState) => void) {
  const shown = (await rpc.call("genui.custom.previewRemove", { contractId: row.id, expected })) as { ok: boolean; preview?: unknown; issues?: Array<{ message: string }> };
  const library: LibraryRow = { id: row.id, name: row.alias, version: "", revision: expected ?? 0, origin: "custom", on: true, available: true, reason: null, installed: 1, active: 0, removable: true };
  setPanel({ kind: "remove", at, library, value: shown.ok ? { preview: shown.preview, definition: true, expected } : null, refusal: shown.ok ? null : (shown.issues ?? []).map((i) => i.message).join(" ") || "It can’t be removed." });
}

function RemovePanel({
  panel,
  rpc,
  busy,
  onClose,
  back,
  alias,
  onTurnOff,
}: {
  panel: Extract<PanelState, { kind: "remove" }>;
  rpc: Rpc;
  busy: boolean;
  onClose(back: readonly string[]): void;
  back: readonly string[];
  alias(id: string): string;
  onTurnOff(at: string): void;
}) {
  const [error, setError] = useState<string | null>(null);
  const cancel = () => onClose(back);
  const definition = panel.value?.definition === true;
  const name = panel.library.name;
  if (panel.value === null) {
    return (
      <Panel title={`${name} can’t be removed`} onClose={cancel} tone="warn">
        <p className="text-sm">{panel.refusal}</p>
        <div className="flex gap-2">
          {definition ? null : (
            <Button size="sm" disabled={busy} onClick={() => onTurnOff(panel.at)}>
              Turn off instead
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={cancel}>
            Cancel
          </Button>
        </div>
      </Panel>
    );
  }
  const preview = panel.value.preview as { removed: string[] };
  const remove = async () => {
    const done = definition
      ? ((await rpc.call("genui.custom.remove", { contractId: panel.library.id, expected: panel.value!.expected as number | null, preview: panel.value!.preview as never })) as { ok: boolean; issues?: Array<{ message: string }> })
      : ((await rpc.call("genui.library.remove", { packId: panel.library.id, preview: false, expect: String(panel.value!.token) })) as WriteResult);
    if (done.ok) return onClose(back);
    setError("message" in done ? String(done.message) : ((done as { issues?: Array<{ message: string }> }).issues ?? []).map((i) => i.message).join(" ") || "Not removed.");
  };
  return (
    <Panel title={`Remove ${name}?`} onClose={cancel} tone="warn">
      <p className="text-sm">
        {definition ? "Replies that used it still read." : `${plural(preview.removed.length, "component")} will no longer be installed.`} You can turn it off instead and keep it.
      </p>
      {definition ? null : <Effect label={`Removed (${preview.removed.length})`} names={preview.removed.map(alias)} />}
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button variant="destructive" size="sm" disabled={busy} onClick={() => void remove()}>
          Remove
        </Button>
        {definition ? null : (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onTurnOff(panel.at)}>
            Turn off instead
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={cancel}>
          Cancel
        </Button>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- add library

type ImportShown =
  | { ok: true; preview: { added: string[]; updated: string[]; removed: string[]; packs: Array<{ id: string; from: number | null; to: number | null }> }; expected: Record<string, number | null>; digests: string[] }
  | { ok: false; code: string; issues?: Array<{ code: string; path?: string; message: string }>; reason?: string };

type Source = { kind: "file"; name: string; text: string } | { kind: "provider"; pluginId: string };
type Providers = { ok: true; plugins: Array<{ pluginId: string; name: string }> } | { ok: false; message: string };
const providerLabel = (plugin: { pluginId: string; name: string }) => `${plugin.name} (${plugin.pluginId})`;

/** A check's answer, for the sources it checked, under the selection it was asked for. */
type Review = { key: number; sources: Source[]; shown: ImportShown };
/** What an answer was asked for: an opening of the Add library panel (null before it mounts) and its selection's generation. */
type Token = { panel: number | null; gen: number };
let addPanels = 0;

/**
 * Adds a library from files or from an installed plugin's packs.get. Both
 * check first (genui.import.preview) and add exactly what was checked
 * (genui.import.commit).
 *
 * What an asynchronous answer was asked for is a Token: this opening of the
 * panel (a new id, taken when it mounts and gone when it unmounts) and the
 * selection's generation, which select() moves on with every change of
 * source, files or plugin and every Check. Every asynchronous call (a file
 * read, the plugin list, a check, an add) goes through settle(token, work,
 * done, failed), the one place an answer reaches the panel: it runs done or
 * failed only while the token's panel is open and its generation current,
 * before any panel effect (a review, busy, an error, closing). A review keeps
 * its generation, and is shown and added only while that is current. An
 * add's install is the server's: it stays, and the Components list reads it
 * again by itself. See the token rule in the design notes.
 */
function AddLibrary({ rpc, onClose }: { rpc: Rpc; onClose(): void }) {
  const [from, setFrom] = useState<"files" | "plugin">("files");
  const [review, setReview] = useState<Review | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [providers, setProviders] = useState<Providers | null>(null);
  const [pluginId, setPluginId] = useState("");
  const [changed, setChanged] = useState(false);
  /** This opening's id while it is mounted, else null. */
  const openPanel = useRef<number | null>(null);
  useEffect(() => {
    openPanel.current = ++addPanels;
    return () => {
      openPanel.current = null;
    };
  }, []);
  const generation = useRef(0);
  const [key, setKey] = useState(0);
  const token = (): Token => ({ panel: openPanel.current, gen: generation.current });
  /** The one way an answer reaches the panel: done or failed runs only while `at` is current. */
  const settle = async <T,>(at: Token, work: () => Promise<T>, done: (value: T) => void, failed: (error: unknown) => void): Promise<void> => {
    let update: () => void;
    try {
      const value = await work();
      update = () => done(value);
    } catch (caught) {
      update = () => failed(caught);
    }
    if (at.panel !== null && at.panel === openPanel.current && at.gen === generation.current) update();
  };
  /** A person changes the selection (or checks again): what was shown goes, and every answer still out for it is dropped. */
  const select = (): Token => {
    generation.current++;
    setKey(generation.current);
    setError(null);
    setChanged(false);
    setBusy(false);
    return token();
  };
  const check = (sources: Source[], at: Token) => {
    setBusy(true);
    return settle(
      at,
      () => rpc.call("genui.import.preview", { sources }) as Promise<ImportShown>,
      (shown) => {
        setBusy(false);
        setReview({ key: at.gen, sources, shown });
      },
      () => {
        setBusy(false);
        setError("Couldn’t read the library.");
      },
    );
  };
  const listProviders = (at: Token) => {
    setProviders(null);
    // Choosing a plugin moves the generation on, so a list that still applies was asked for after any choice.
    return settle(
      at,
      () => rpc.call("genui.import.providers", null) as Promise<Providers>,
      (answer) => {
        setProviders(answer);
        if (answer.ok && answer.plugins.length > 0) setPluginId(answer.plugins[0]!.pluginId);
      },
      (caught) => setProviders({ ok: false, message: caught instanceof Error ? caught.message : String(caught) }),
    );
  };
  const switchTo = (next: "files" | "plugin") => {
    const at = select();
    setFrom(next);
    if (next === "plugin" && providers === null) void listProviders(at);
  };
  const choose = (list: FileList | null) => {
    const at = select();
    if (list === null || list.length === 0) return;
    setBusy(true);
    // The same token carries on from the read into its check.
    void settle(
      at,
      () => Promise.all([...list].map(async (file): Promise<Source> => ({ kind: "file", name: file.name, text: await file.text() }))),
      (sources) => void check(sources, at),
      () => {
        setBusy(false);
        setError("Couldn’t read the library.");
      },
    );
  };
  const choosePlugin = (next: string) => {
    select();
    setPluginId(next);
  };
  /** The review for the current selection, or null: nothing older is shown or added. */
  const shownFor = review !== null && review.key === key ? review : null;
  const shown = shownFor?.shown ?? null;
  const add = () => {
    if (shownFor === null || !shownFor.shown.ok) return;
    const at = token();
    const { sources } = shownFor;
    const checked = shownFor.shown;
    setBusy(true);
    return settle(
      at,
      () => rpc.call("genui.import.commit", { sources, expected: checked.expected, preview: checked.preview, digests: checked.digests }) as Promise<ImportShown>,
      (done) => {
        setBusy(false);
        if (done.ok) return onClose();
        // A plugin whose answer moved: keep the plugin, drop the old review, ask for a new check.
        if (sources[0]?.kind === "provider" && done.reason === "source-changed") {
          setReview(null);
          setChanged(true);
          return;
        }
        setReview({ key: at.gen, sources, shown: done });
      },
      () => {
        // A lost reply can follow an accepted write.
        setBusy(false);
        setError("Couldn’t confirm whether the library was added. Check the library list.");
      },
    );
  };
  const id = useId();
  const plugins = providers?.ok ? providers.plugins : [];
  const origin =
    from === "plugin"
      ? (() => {
          const plugin = plugins.find((p) => p.pluginId === (shownFor?.sources[0] as { pluginId?: string } | undefined)?.pluginId);
          return plugin === undefined ? pluginId : providerLabel(plugin);
        })()
      : listed((shownFor?.sources ?? []).map((s) => (s.kind === "file" ? s.name : s.pluginId)));
  return (
    <Panel title="Add a library" onClose={onClose}>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground" aria-hidden="true">
          Add from
        </span>
        <RadioGroup
          label="Add from"
          value={from}
          options={[
            { value: "files", label: "Files" },
            { value: "plugin", label: "An installed plugin" },
          ]}
          onChange={switchTo}
        />
      </div>
      {from === "files" ? (
        <>
          <label htmlFor={id} className="text-sm">
            Library files (JSON)
          </label>
          <input id={id} type="file" accept=".json,application/json" multiple onChange={(event) => choose(event.target.files)} className="text-sm" />
        </>
      ) : providers === null ? (
        <p className="text-sm text-muted-foreground">Listing plugins…</p>
      ) : !providers.ok ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-sm text-destructive">
            Couldn’t list plugins.
          </p>
          <Button variant="outline" size="sm" onClick={() => void listProviders(token())}>
            Try again
          </Button>
        </div>
      ) : plugins.length === 0 ? (
        <p className="text-sm text-muted-foreground">No plugins are offering component libraries here. You can add a library from Files.</p>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">
            Plugin
            <select
              className={SELECT}
              value={pluginId}
              disabled={busy}
              onChange={(event) => choosePlugin(event.target.value)}
            >
              {plugins.map((plugin) => (
                <option key={plugin.pluginId} value={plugin.pluginId}>
                  {providerLabel(plugin)}
                </option>
              ))}
            </select>
          </label>
          <Button variant="outline" size="sm" className="w-fit" disabled={busy || pluginId === ""} onClick={() => void check([{ kind: "provider", pluginId }], select())}>
            Check
          </Button>
        </div>
      )}
      {busy ? <p className="text-sm text-muted-foreground">Checking…</p> : null}
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {changed ? (
        <p role="alert" className="text-sm text-destructive">
          This plugin’s libraries changed since you checked them. Check again before adding.
        </p>
      ) : null}
      {shown === null ? null : shown.ok ? (
        <div className="flex flex-col gap-2">
          {shown.preview.packs.map((step) => (
            <p key={step.id} className="text-sm">
              <code className="text-xs">{step.id}</code>: {step.from === null ? `new, revision ${step.to}` : `revision ${step.from} → ${step.to ?? "removed"}`}
            </p>
          ))}
          {shown.preview.added.length > 0 ? <Effect label={`Added (${shown.preview.added.length})`} names={shown.preview.added} /> : null}
          {shown.preview.updated.length > 0 ? <Effect label={`Updated (${shown.preview.updated.length})`} names={shown.preview.updated} /> : null}
          {shown.preview.removed.length > 0 ? <Effect label={`Removed (${shown.preview.removed.length})`} names={shown.preview.removed} /> : null}
        </div>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">From {origin}. Nothing was added.</p>
          <IssueList
            label="This library can’t be added"
            issues={(shown.issues ?? [{ code: shown.code, message: shown.reason === "source-changed" ? "A file changed since it was checked; choose it again." : "The library changed since it was checked; check it again." }]).map((issue) => ({
              code: issue.code,
              path: "path" in issue && issue.path !== undefined ? issue.path : "",
              message: issue.message,
            }))}
          />
        </>
      )}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || shown === null || !shown.ok} onClick={() => void add()}>
          Add library
        </Button>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------- custom definition

const TEMPLATE = `{
  "name": "status-card",
  "alias": "StatusCardV1",
  "purpose": "A titled status card.",
  "props": [{ "name": "heading", "type": { "type": "string", "maxLength": 200 }, "optional": false }],
  "template": { "use": "CoreCardV1", "props": { "title": { "input": "heading" } } },
  "examples": [{ "title": "Basic", "props": { "heading": "Build" } }]
}`;

type Issue = { code: string; path: string; message: string };

/** What editing `row` keeps: its contract ID's name and major. */
function editingOf(row: ComponentRow): Editing {
  const named = /^custom\/([a-z][a-z0-9-]*)@(\d+)$/.exec(row.id);
  return { id: row.id, alias: row.alias, name: named?.[1] ?? "", major: Number(named?.[2] ?? 1) };
}

/** Editing keeps the contract ID: the name and major the editor opened with. */
export interface Editing {
  id: string;
  alias: string;
  name: string;
  major: number;
}

/**
 * Writes or edits a custom definition: Check validates and previews it,
 * Save commits exactly the text that was checked. A check answers only the
 * text it was asked about: editing while it runs drops its answer, and the
 * text is read-only while a check or save is running.
 */
function CustomEditor({ rpc, expected, initial = TEMPLATE, editing = null, onClose }: { rpc: Rpc; expected: number | null; initial?: string; editing?: Editing | null; onClose(): void }) {
  const id = useId();
  const [text, setText] = useState(initial);
  const [checked, setChecked] = useState<{ text: string; definition: unknown; preview: unknown } | null>(null);
  const [issues, setIssues] = useState<Issue[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Moves with every edit, so an answer for older text is dropped.
  const draft = useRef(0);
  const check = async () => {
    const asked = { text, n: draft.current };
    setChecked(null);
    setIssues(null);
    let definition: unknown;
    try {
      definition = JSON.parse(asked.text);
    } catch (error) {
      return setIssues([{ code: "invalid-json", path: "", message: error instanceof Error ? error.message : "Not JSON." }]);
    }
    const renamed = editing === null ? null : renameIssue(definition, editing);
    if (renamed !== null) return setIssues([renamed]);
    setBusy(true);
    try {
      const shown = (await rpc.call("genui.custom.preview", { definition: definition as never, expected })) as { ok: boolean; preview?: unknown; issues?: Array<{ code: string; path?: string; message: string }> };
      if (asked.n !== draft.current) return;
      if (!shown.ok) return setIssues((shown.issues ?? []).map((i) => ({ code: i.code, path: i.path ?? "", message: i.message })));
      setChecked({ text: asked.text, definition, preview: shown.preview });
    } finally {
      setBusy(false);
    }
  };
  // Only a check of the text on screen can be saved.
  const ready = checked !== null && checked.text === text ? checked : null;
  const save = async () => {
    if (ready === null) return;
    setBusy(true);
    try {
      const done = (await rpc.call("genui.custom.save", { definition: ready.definition as never, expected, preview: ready.preview as never })) as { ok: boolean; issues?: Array<{ code: string; path?: string; message: string }>; code?: string };
      if (done.ok) return onClose();
      setChecked(null);
      setIssues((done.issues ?? [{ code: done.code ?? "conflict", message: "It changed since it was checked; check it again." }]).map((i) => ({ code: i.code, path: i.path ?? "", message: i.message })));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title={editing === null ? "Add a custom component" : `Edit ${editing.alias}`} onClose={onClose}>
      <label htmlFor={id} className="text-sm">
        Definition (JSON): name, alias, purpose, props, a template of installed components, and examples
      </label>
      {editing === null ? null : (
        <p className="text-xs text-muted-foreground">
          Saving replaces <code>{editing.id}</code> and raises its definition revision. Keep its name and major.
        </p>
      )}
      <textarea
        id={id}
        value={text}
        spellCheck={false}
        rows={12}
        readOnly={busy}
        aria-invalid={issues !== null}
        aria-describedby={issues === null ? undefined : `${id}-issues`}
        onChange={(event) => {
          draft.current += 1;
          setText(event.target.value);
          setChecked(null);
          setIssues(null);
        }}
        className="w-full rounded-md border border-input bg-transparent p-2 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring read-only:opacity-70"
      />
      {issues === null ? null : (
        <div id={`${id}-issues`}>
          <IssueList issues={issues} />
        </div>
      )}
      {ready === null ? null : <ComponentPreview target={{ definition: ready.definition }} />}
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>
          Check and preview
        </Button>
        <Button size="sm" disabled={busy || ready === null} onClick={() => void save()}>
          Save
        </Button>
        <Button variant="outline" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </Panel>
  );
}

/** An issue when an edit names another contract than the one being edited. */
function renameIssue(definition: unknown, editing: Editing): Issue | null {
  const named = typeof definition === "object" && definition !== null ? (definition as { name?: unknown; major?: unknown }) : {};
  if (named.name === editing.name && (named.major ?? 1) === editing.major) return null;
  return {
    code: "renamed",
    path: named.name === editing.name ? "definition.major" : "definition.name",
    message: `Editing keeps the name ${editing.name} and major ${editing.major}. To make another component, use Add custom component….`,
  };
}
