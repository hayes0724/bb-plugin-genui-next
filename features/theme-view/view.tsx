// The Theme view: the active BB theme, where each setting's value comes from,
// scoped resets and a local preview. It reads `theme.status`, shows answers in
// commit order (background/order.ts) and re-reads on any feature's change
// signal, since a feature editor's save signals only its own channel.
//
// Every reset is a checked `theme.inherit` against the revision on screen: a
// setting changed elsewhere since is refused, and the row offers Keep current
// or Apply mine. While a reset is out its rows show the value it reveals; a
// failure restores the confirmed value and says why. Reset to theme names the
// palette and is `theme.reapply` against what its confirmation showed (epoch,
// revision, palette and activation): Confirm first re-reads the status and
// asks again when the palette or the edits it would clear have changed, and
// the server refuses the reset when the head moved after the re-read, which
// asks again too. A dialog closed while its re-read is out sends nothing.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import type { BasisInput, Conflict } from "../appearance/model";
import { FEATURE_CHANNELS } from "../appearance/signal";
import { createSnapshotOrder } from "../background/order";
import { useShell, type ThemeMemory } from "../shell/context";
import type { ReviewedThemeInput, ThemeStatus } from "../theme-sync/model";
import type { rpcContract } from "../theme-sync/server";
import { Preview } from "./preview";
import { buildModel, FILTERS, filterGroups, filterProblems, focusAfter, headerOf, resetPlan, type Filter, type ResetPlan, type Row, type ThemeModel } from "./rows";

const APPEARANCE = { section: "appearance" } as const;

/** An attribute selector value; setting paths hold no quotes, but a key from a theme might. */
const attr = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Re-reads on a change signal; one per channel, so the hook count never changes. */
function OnSignal({ channel, onSignal }: { channel: string; onSignal: (payload: unknown) => void }): null {
  useRealtime(channel, onSignal);
  return null;
}

/** A link to BB's Appearance settings: a real href, routed in place on a plain click. */
function AppearanceLink({ children, className }: { children: ReactNode; className?: string }) {
  const navigate = useBbNavigate();
  return (
    <a
      href={navigate.experimental_settingsHref(APPEARANCE)}
      className={className ?? "text-sm text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring rounded-sm"}
      onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
        event.preventDefault();
        navigate.experimental_toSettings(APPEARANCE);
      }}
    >
      {children}
    </a>
  );
}

type Notice =
  | { kind: "error"; text: string }
  | { kind: "conflict"; text: string; paths: string[]; origin: Origin; retry: boolean }
  | { kind: "info"; text: string };

/** What started a write, for where focus goes when it ends. */
type Origin = { kind: "row"; path: string; before: string[] } | { kind: "group"; owner: string } | { kind: "all" };

type PendingFocus = { kind: "row"; path: string; before: string[] } | { kind: "selector"; selector: string } | { kind: "restore"; memory: ThemeMemory };

interface Dialog {
  /** Each opened dialog's own; a re-read acts only if its dialog is still the one open. */
  id: number;
  plan: ResetPlan;
  basis: BasisInput;
  /** Reset to theme: what the confirmation shows, sent as the reapply's `expected`. */
  reviewed: ReviewedThemeInput | null;
  /** The palette's display name, in the title and the confirm button. */
  palette: string;
  scope: Origin;
  opener: HTMLElement | null;
  changed: null | "theme" | "edits";
  /** Confirm's re-read is out: Confirm is disabled. */
  checking: boolean;
}

const visiblePaths = (model: ThemeModel, filter: Filter, query: string, isOpen: (owner: string, byDefault: boolean) => boolean) =>
  filterGroups(model, filter, query).flatMap((group) => (isOpen(group.owner, group.open) ? group.rows.map((row) => row.path) : []));

export function ThemeView() {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const shell = useShell();
  const connection = useRealtimeConnectionState();
  const ids = useId();
  const initial = shell?.memory?.value ?? null;

  const [status, setStatus] = useState<ThemeStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<Filter>(initial?.filter ?? "all");
  const [query, setQuery] = useState(initial?.query ?? "");
  const [open, setOpen] = useState<Record<string, boolean>>(initial?.open ?? {});
  const [details, setDetails] = useState<ReadonlySet<string>>(new Set());
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(new Map());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);

  const order = useRef(createSnapshotOrder());
  const live = useRef(true);
  const hasConnected = useRef(false);
  const pendingFocus = useRef<PendingFocus | null>(shell?.memory?.focus === true ? { kind: "restore", memory: shell.memory.value } : null);
  // A write's reply may be older than what is shown (its change signal's
  // re-read landed first) and then changes nothing, so asking for focus
  // renders by itself.
  const [focusAsked, setFocusAsked] = useState(0);
  const askFocus = useCallback((target: PendingFocus) => {
    pendingFocus.current = target;
    setFocusAsked((count) => count + 1);
  }, []);
  const root = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLSelectElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const dialogSeq = useRef(0);
  /** The open dialog's id, or null; read after an await, where state would be stale. */
  const openDialogId = useRef<number | null>(null);
  const present = useCallback((next: Dialog | null) => {
    openDialogId.current = next?.id ?? null;
    setDialog(next);
  }, []);

  const show = useCallback((next: ThemeStatus, admit: (stamp: ThemeStatus) => boolean) => {
    if (!live.current || !admit(next)) return false;
    setStatus(next);
    setLoadError(null);
    return true;
  }, []);

  const read = useCallback((): Promise<ThemeStatus | null> => {
    const ticket = order.current.send();
    return rpc.call("theme.status", null).then(
      (next) => {
        show(next, ticket.admit);
        return next;
      },
      (cause: unknown) => {
        if (live.current && ticket.current()) setLoadError(`Could not read the theme status: ${messageOf(cause)}`);
        return null;
      },
    );
  }, [rpc, show]);

  useEffect(() => {
    live.current = true;
    void read();
    return () => {
      live.current = false;
    };
  }, [read]);

  useEffect(() => {
    if (connection !== "connected") return;
    if (hasConnected.current) void read();
    hasConnected.current = true;
  }, [connection, read]);

  const onSignal = useCallback(
    (payload: unknown) => {
      if (order.current.isNew(payload)) void read();
    },
    [read],
  );

  // The palette's display name: BB's catalog names plugin themes; built-ins show their id.
  const themeId = status?.themeId ?? null;
  useEffect(() => {
    if (themeId === null) return;
    let current = true;
    Promise.resolve()
      .then(() => sdk.theme.catalog())
      .then(
        (catalog) => {
          if (current) setNames(Object.fromEntries(catalog.plugins.map((entry) => [entry.id, entry.name])));
        },
        () => {},
      );
    return () => {
      current = false;
    };
  }, [sdk, themeId]);

  const model = useMemo(() => (status === null ? null : buildModel(status)), [status]);
  const filtered = filter !== "all" || query.trim() !== "";
  // Groups closed while a filter or search is on; every match shows open until then.
  const [closedWhileFiltered, setClosedWhileFiltered] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setClosedWhileFiltered(new Set()), [filter, query]);
  // A group's first-visit state is taken once, so a reset never folds a group away under the person.
  useEffect(() => {
    if (model === null) return;
    setOpen((current) => {
      const missing = model.groups.filter((group) => !Object.hasOwn(current, group.owner));
      return missing.length === 0 ? current : { ...current, ...Object.fromEntries(missing.map((group) => [group.owner, group.open])) };
    });
  }, [model]);
  const isOpen = useCallback(
    (owner: string, byDefault: boolean) => (filtered ? !closedWhileFiltered.has(owner) : (open[owner] ?? byDefault)),
    [open, filtered, closedWhileFiltered],
  );
  const toggle = (owner: string, expanded: boolean) => {
    if (filtered) {
      setClosedWhileFiltered((current) => {
        const next = new Set(current);
        if (expanded) next.add(owner);
        else next.delete(owner);
        return next;
      });
    } else {
      setOpen((current) => ({ ...current, [owner]: !expanded }));
    }
  };
  const order_ = useMemo(() => (model === null ? [] : visiblePaths(model, filter, query, isOpen)), [model, filter, query, isOpen]);

  // The shell keeps this view's state while another view is shown.
  const remember = shell?.remember;
  useEffect(() => {
    remember?.({ filter, query, open, order: order_, focusPath: null });
  }, [remember, filter, query, open, order_]);

  const focusRow = useCallback((path: string, prefer?: "edit") => {
    const row = root.current?.querySelector<HTMLElement>(`[data-gnx-row=${attr(path)}]`);
    if (row === null || row === undefined) return false;
    const edit = prefer === "edit" ? row.querySelector<HTMLElement>("[data-gnx-edit]") : null;
    (edit ?? row).focus();
    return true;
  }, []);

  // Focus that waits for the render after a write or a return from another view.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null || model === null) return;
    pendingFocus.current = null;
    if (target.kind === "selector") {
      root.current?.querySelector<HTMLElement>(target.selector)?.focus();
      return;
    }
    const path = target.kind === "row" ? target.path : target.memory.focusPath;
    const before = target.kind === "row" ? target.before : target.memory.order;
    const next = path === null ? null : focusAfter(before, path, order_);
    if (next === null || !focusRow(next, next === path && target.kind === "restore" ? "edit" : undefined)) filterRef.current?.focus();
    if (target.kind === "restore") shell?.restored();
  }, [model, order_, focusRow, shell, focusAsked]);

  const dialogId = dialog?.id ?? null;
  const dialogPlan = dialog?.plan ?? null;
  useEffect(() => {
    if (dialogId !== null) dialogRef.current?.focus();
  }, [dialogId, dialogPlan]);

  // ---- Writes -----------------------------------------------------------------

  const label = (rows: readonly Row[]) => (rows.length === 1 ? rows[0]!.label : `${rows.length} settings`);

  const inherit = useCallback(
    (rows: readonly Row[], basis: BasisInput, origin: Origin) => {
      const paths = rows.map((row) => row.path);
      setNotice(null);
      setPending((current) => {
        const next = new Map(current);
        for (const row of rows) next.set(row.path, row.reset?.revealed ?? row.themeValue);
        return next;
      });
      const settle = () =>
        setPending((current) => {
          const next = new Map(current);
          for (const path of paths) next.delete(path);
          return next;
        });
      const ticket = order.current.send();
      rpc.call("theme.inherit", { paths, expected: basis }).then(
        (reply) => {
          if (!live.current) return;
          settle();
          show(reply.status, ticket.admit);
          if (reply.conflict !== undefined) {
            setNotice(conflictNotice(reply.conflict, reply.status, rows, origin));
            return;
          }
          if (origin.kind === "row") askFocus({ kind: "row", path: origin.path, before: origin.before });
          else if (origin.kind === "group") askFocus({ kind: "selector", selector: `[data-gnx-group=${attr(origin.owner)}]` });
        },
        (cause: unknown) => {
          if (!live.current) return;
          settle();
          setNotice({ kind: "error", text: `Could not reset ${label(rows)}: ${messageOf(cause)}` });
        },
      );
    },
    [rpc, show, askFocus],
  );

  const basisOf = (shown: ThemeStatus): BasisInput => ({ epoch: shown.epoch, revision: shown.revision });
  const reviewedOf = (shown: ThemeStatus): ReviewedThemeInput | null =>
    shown.identity === null ? null : { epoch: shown.epoch, revision: shown.revision, identity: shown.identity, activationRev: shown.activationRev };
  const paletteOf = (shown: ThemeStatus) => headerOf(shown, shown.themeId === null ? null : (names[shown.themeId] ?? null)).title;

  const resetRow = (row: Row) => {
    if (status === null || pending.has(row.path)) return;
    inherit([row], basisOf(status), { kind: "row", path: row.path, before: order_ });
  };

  const dialogFor = (shown: ThemeStatus, scope: Origin, opener: HTMLElement | null, changed: Dialog["changed"]): Dialog => {
    dialogSeq.current += 1;
    return {
      id: dialogSeq.current,
      plan: resetPlan(buildModel(shown), scope.kind === "group" ? { kind: "group", owner: scope.owner } : { kind: "all" }),
      basis: basisOf(shown),
      reviewed: reviewedOf(shown),
      palette: paletteOf(shown),
      scope,
      opener,
      changed,
      checking: false,
    };
  };

  const openDialog = (scope: Origin, opener: HTMLElement) => {
    if (status === null) return;
    present(dialogFor(status, scope, opener, null));
  };

  const closeDialog = (focusOpener: boolean) => {
    const opener = dialog?.opener ?? null;
    present(null);
    if (focusOpener) opener?.focus();
  };

  /** Reset to theme again, after the head moved: the new list, or a notice when there is no theme to reset to. */
  const askAgain = (fresh: ThemeStatus, from: Dialog, changed: "theme" | "edits") => {
    if (!buildModel(fresh).canResetToTheme) {
      present(null);
      setNotice({ kind: "info", text: "Nothing was reset: the theme changed." });
      return;
    }
    present(dialogFor(fresh, from.scope, from.opener, changed));
  };

  const confirm = async () => {
    if (dialog === null || openDialogId.current !== dialog.id) return;
    if (dialog.plan.action === "inherit") {
      present(null);
      inherit(dialog.plan.rows, dialog.basis, dialog.scope);
      return;
    }
    // Confirm is disabled until the re-read answers. After it, only the dialog
    // still open acts: Cancel or Escape meanwhile closes it and nothing is
    // sent; a second confirm that slipped through finds this one answered.
    const asked = dialog;
    setDialog({ ...asked, checking: true });
    const fresh = await read();
    if (!live.current || openDialogId.current !== asked.id) return;
    if (fresh === null) {
      present(asked);
      return;
    }
    const reviewed = reviewedOf(fresh);
    const samePalette =
      reviewed !== null &&
      asked.reviewed !== null &&
      reviewed.epoch === asked.reviewed.epoch &&
      reviewed.identity === asked.reviewed.identity &&
      reviewed.activationRev === asked.reviewed.activationRev;
    const listed = (plan: ResetPlan) => plan.rows.map((row) => `${row.path}=${row.inUse}→${row.reset?.revealed ?? row.themeValue}`).join("\n");
    if (!samePalette) return askAgain(fresh, asked, "theme");
    if (listed(resetPlan(buildModel(fresh), { kind: "all" })) !== listed(asked.plan)) return askAgain(fresh, asked, "edits");
    present(null);
    const ticket = order.current.send();
    rpc.call("theme.reapply", { expected: asked.reviewed! }).then(
      (reply) => {
        if (!live.current) return;
        show(reply.status, ticket.admit);
        if (reply.outcome === "conflict") {
          askAgain(reply.status, asked, reply.conflict?.reason === "leaf" ? "edits" : "theme");
          return;
        }
        setNotice(reply.outcome === "published" || reply.outcome === "unchanged" ? null : { kind: "info", text: reply.message ?? `Reset to theme: ${reply.outcome}.` });
        askFocus({ kind: "selector", selector: "[data-gnx-reset-all]" });
      },
      (cause: unknown) => {
        if (live.current) setNotice({ kind: "error", text: `Could not reset to theme: ${messageOf(cause)}` });
      },
    );
  };

  const retry = () => {
    const ticket = order.current.send();
    rpc.call("theme.retry", null).then(
      (reply) => {
        if (!live.current) return;
        show(reply.status, ticket.admit);
        setNotice(reply.message === undefined ? null : { kind: "info", text: reply.message });
      },
      (cause: unknown) => {
        if (live.current) setNotice({ kind: "error", text: `Could not retry: ${messageOf(cause)}` });
      },
    );
  };

  const applyMine = (conflict: Extract<Notice, { kind: "conflict" }>) => {
    if (status === null || model === null) return;
    const rows = model.groups.flatMap((group) => group.rows).filter((row) => conflict.paths.includes(row.path));
    inherit(rows, basisOf(status), conflict.origin);
  };

  const keepCurrent = (conflict: Extract<Notice, { kind: "conflict" }>) => {
    setNotice(null);
    const first = conflict.paths[0];
    if (first !== undefined && !focusRow(first)) filterRef.current?.focus();
  };

  // ---- Render -----------------------------------------------------------------

  const signals = FEATURE_CHANNELS.map((channel) => <OnSignal key={channel} channel={channel} onSignal={onSignal} />);
  if (status === null || model === null) {
    return (
      <div ref={root}>
        {signals}
        {loadError === null ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <p role="alert" className="text-sm text-destructive">
            {loadError}
          </p>
        )}
      </div>
    );
  }

  const name = status.themeId === null ? null : (names[status.themeId] ?? null);
  const header = headerOf(status, name);
  const groups = filterGroups(model, filter, query);
  const views = new Map((shell?.views ?? []).map((view) => [view.id, view]));
  const showColours = filter === "all" && (query.trim() === "" || "colours".includes(query.trim().toLowerCase()));
  const problems = filterProblems(model, filter, query);

  return (
    <div ref={root} data-gnx-theme-view="" className="@container flex flex-col gap-4">
      {signals}
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 className="text-base font-medium text-foreground">{header.title}</h3>
          <AppearanceLink>Change in Appearance</AppearanceLink>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className={header.tone === "problem" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
            {header.line}
          </p>
          {header.retry ? (
            <Button variant="outline" size="sm" onClick={retry}>
              Retry
            </Button>
          ) : null}
        </div>
        {model.activation ? <p className="text-xs text-muted-foreground">Your edits last until you change themes.</p> : null}
      </header>

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          Show
          <select
            ref={filterRef}
            value={filter}
            onChange={(event) => setFilter(event.target.value as Filter)}
            className="h-8 rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {FILTERS.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {`${entry.label} (${model.counts[entry.id]})`}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-48 flex-1 flex-col gap-1 text-xs text-muted-foreground">
          Find a setting
          <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8" />
        </label>
        {model.canResetToTheme ? (
          <Button data-gnx-reset-all="" variant="outline" size="sm" onClick={(event) => openDialog({ kind: "all" }, event.currentTarget)}>
            Reset to theme…
          </Button>
        ) : null}
      </div>

      {notice === null ? null : notice.kind === "conflict" ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-sm text-foreground">
          <span>{notice.text}</span>
          {notice.retry ? (
            <>
              <Button variant="outline" size="sm" onClick={() => keepCurrent(notice)}>
                Keep current
              </Button>
              <Button variant="outline" size="sm" onClick={() => applyMine(notice)}>
                Apply mine
              </Button>
            </>
          ) : (
            <Button variant="outline" size="sm" onClick={() => keepCurrent(notice)}>
              Keep current
            </Button>
          )}
        </div>
      ) : (
        <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
          {notice.text}
        </p>
      )}

      {dialog === null ? null : (
        <ConfirmDialog
          dialog={dialog}
          refEl={dialogRef}
          titleId={`${ids}-dialog`}
          onConfirm={() => void confirm()}
          onCancel={() => closeDialog(true)}
        />
      )}

      {problems.length > 0 ? (
        <ul aria-label="Not applied from this theme" className="flex flex-col gap-1 text-sm text-destructive">
          {problems.map((problem) => (
            <li key={problem.path}>{`${problem.path} · ${problem.message}`}</li>
          ))}
        </ul>
      ) : null}

      <table role="table" className={TABLE}>
        <Columns />
        <thead role="rowgroup" className={`text-xs text-muted-foreground ${NARROW_HIDDEN}`}>
          <tr role="row">
            <th role="columnheader" scope="col" className="py-1 font-normal">Setting</th>
            <th role="columnheader" scope="col" className="py-1 font-normal">Theme value</th>
            <th role="columnheader" scope="col" className="py-1 font-normal">In use</th>
            <th role="columnheader" scope="col" className="py-1 font-normal">Source</th>
            <th role="columnheader" scope="col" className="py-1 font-normal">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        {showColours ? (
          <tbody role="rowgroup" className={BODY}>
            <tr role="row" data-gnx-row="colours" tabIndex={-1} className={ROW}>
              <td role="cell" className={NAME_CELL}>Colours</td>
              <ValueCell label="Theme value" className="text-foreground">{header.title}</ValueCell>
              <ValueCell label="In use" className="text-foreground">{header.title}</ValueCell>
              <ValueCell label="Source">
                <AppearanceLink>BB Appearance</AppearanceLink>
              </ValueCell>
              <td role="cell" className={ACTION_CELL} />
            </tr>
          </tbody>
        ) : null}
      </table>

      {groups.length === 0 && !showColours && problems.length === 0 ? <p className="text-sm text-muted-foreground">No settings match.</p> : null}

      {groups.map((group) => {
        const expanded = isOpen(group.owner, group.open);
        const tableId = `${ids}-group-${group.owner}`;
        const full = model.groups.find((candidate) => candidate.owner === group.owner)!;
        const plan = resetPlan(model, { kind: "group", owner: group.owner });
        return (
          <section key={group.owner} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-sm font-medium text-foreground">
                <button
                  type="button"
                  data-gnx-group={group.owner}
                  aria-expanded={expanded}
                  aria-controls={tableId}
                  onClick={() => toggle(group.owner, expanded)}
                  className="inline-flex items-center gap-1 rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Chevron open={expanded} />
                  {group.title}
                </button>
              </h4>
              <span className="text-xs text-muted-foreground">{`${full.rows.length} setting${full.rows.length === 1 ? "" : "s"}`}</span>
              {plan.paths.length > 0 ? (
                <Button variant="ghost" size="sm" className="ml-auto" onClick={(event) => openDialog({ kind: "group", owner: group.owner }, event.currentTarget)}>
                  {plan.title}
                </Button>
              ) : null}
            </div>
            {expanded ? (
              <table role="table" id={tableId} aria-label={group.title} className={TABLE}>
                <Columns />
                <thead role="rowgroup" className={`sr-only ${NARROW_HIDDEN}`}>
                  <tr role="row">
                    <th role="columnheader" scope="col">Setting</th>
                    <th role="columnheader" scope="col">Theme value</th>
                    <th role="columnheader" scope="col">In use</th>
                    <th role="columnheader" scope="col">Source</th>
                    <th role="columnheader" scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody role="rowgroup" className={BODY}>
                  {group.rows.map((row) => (
                    <SettingRow
                      key={row.path}
                      row={row}
                      saving={pending.get(row.path)}
                      detailsOpen={details.has(row.path)}
                      detailsId={`${ids}-details-${row.path}`}
                      editor={row.editor === null ? undefined : views.get(row.editor)}
                      onDetails={() =>
                        setDetails((current) => {
                          const next = new Set(current);
                          if (next.has(row.path)) next.delete(row.path);
                          else next.add(row.path);
                          return next;
                        })
                      }
                      onReset={() => resetRow(row)}
                      onEdit={(viewId) => shell?.openAt(viewId, row.path, { filter, query, open, order: order_, focusPath: row.path })}
                    />
                  ))}
                </tbody>
              </table>
            ) : null}
          </section>
        );
      })}

      <Preview values={Object.fromEntries(Object.entries(status.leaves).map(([path, leaf]) => [path, leaf.value]))} />
    </div>
  );
}

/** A disclosure chevron: right when closed, down when open. Decorative; the button's aria-expanded says the state. */
function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      data-gnx-chevron=""
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform${open ? " rotate-90" : ""}`}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

// The settings tables reflow by the Theme view's own width (a container query,
// so a narrow window, 200% zoom and BB's rail all count, apart from the shell's
// tab/picker switch): below 40rem each setting is its name, then its values
// with their labels, then its actions on a line of their own. Explicit roles
// keep the table semantics while the display changes.
const TABLE = "w-full table-fixed text-left text-sm @max-[40rem]:block";
const BODY = "@max-[40rem]:block";
const NARROW_HIDDEN = "@max-[40rem]:hidden";
const ROW =
  "border-t border-border/60 align-top focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring @max-[40rem]:flex @max-[40rem]:flex-col @max-[40rem]:gap-1 @max-[40rem]:py-2";
const DETAILS_ROW = "@max-[40rem]:block";
const NAME_CELL = "py-2 pr-2 text-foreground break-words @max-[40rem]:block @max-[40rem]:p-0 @max-[40rem]:font-medium";
const ACTION_CELL = "py-1 @max-[40rem]:block @max-[40rem]:p-0 @max-[40rem]:pt-1";

/** A value cell: its column header names it on a wide panel; on a narrow one its own label does. */
function ValueCell({ label, className, children }: { label: string; className?: string | undefined; children: ReactNode }) {
  return (
    <td role="cell" className={`py-2 pr-2 break-words ${className ?? "text-muted-foreground"} @max-[40rem]:flex @max-[40rem]:gap-2 @max-[40rem]:p-0`}>
      <span data-gnx-label="" className="hidden w-24 shrink-0 text-xs leading-5 text-muted-foreground @max-[40rem]:inline">
        {label}
      </span>
      <span data-gnx-value="" className="min-w-0 break-words">
        {children}
      </span>
    </td>
  );
}

function Columns() {
  return (
    <colgroup>
      <col className="w-[30%]" />
      <col className="w-[18%]" />
      <col className="w-[18%]" />
      <col className="w-[14%]" />
      <col className="w-[20%]" />
    </colgroup>
  );
}

function conflictNotice(conflict: Conflict, current: ThemeStatus, rows: readonly Row[], origin: Origin): Notice {
  if (conflict.reason !== "leaf") {
    return { kind: "conflict", text: "The theme changed since you looked; showing what is in use now.", paths: rows.map((row) => row.path), origin, retry: false };
  }
  const now = buildModel(current);
  const byPath = new Map(now.groups.flatMap((group) => group.rows).map((row) => [row.path, row]));
  const parts = conflict.conflicts.map((entry) => {
    const row = byPath.get(entry.path);
    return `${row?.label ?? entry.path} changed elsewhere: now ${row?.inUse ?? String(entry.current)}`;
  });
  return { kind: "conflict", text: `${parts.join("; ")}.`, paths: conflict.conflicts.map((entry) => entry.path), origin, retry: true };
}

function SettingRow({
  row,
  saving,
  detailsOpen,
  detailsId,
  editor,
  onDetails,
  onReset,
  onEdit,
}: {
  row: Row;
  saving: string | undefined;
  detailsOpen: boolean;
  detailsId: string;
  editor: { id: string; label: string } | undefined;
  onDetails: () => void;
  onReset: () => void;
  onEdit: (viewId: string) => void;
}) {
  const hasDetails = row.requested !== undefined || row.reason !== undefined || row.keptFrom !== undefined;
  const busy = saving !== undefined;
  return (
    <>
      <tr role="row" data-gnx-row={row.path} tabIndex={-1} aria-busy={busy} className={ROW}>
        <td role="cell" className={NAME_CELL}>{row.label}</td>
        <ValueCell label="Theme value">{row.themeValue}</ValueCell>
        <ValueCell label="In use" className="text-foreground">{busy ? saving : row.inUse}</ValueCell>
        <ValueCell label="Source" className={row.attention ? "text-destructive" : undefined}>{busy ? "Saving…" : row.sourceLabel}</ValueCell>
        <td role="cell" className={ACTION_CELL}>
          <div className="flex min-w-0 flex-wrap justify-end gap-1 @max-[40rem]:justify-start">
            {hasDetails ? (
              <Button variant="ghost" size="sm" aria-label={`Details for ${row.label}`} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={onDetails}>
                Details
              </Button>
            ) : null}
            {row.reset !== null ? (
              <Button variant="outline" size="sm" aria-label={row.reset.name} onClick={onReset} className="min-w-0 max-w-full">
                <span className="truncate">{row.reset.label}</span>
              </Button>
            ) : null}
            {editor !== undefined ? (
              <Button data-gnx-edit="" variant="ghost" size="sm" aria-label={`Edit ${row.label} in ${editor.label}`} onClick={() => onEdit(editor.id)}>
                Edit
              </Button>
            ) : null}
          </div>
        </td>
      </tr>
      {hasDetails ? (
        <tr role="row" id={detailsId} hidden={!detailsOpen} className={detailsOpen ? DETAILS_ROW : undefined}>
          <td role="cell" colSpan={5} className="pb-2 text-xs text-muted-foreground break-words">
            <dl className="flex flex-col gap-0.5">
              {row.requested !== undefined ? <div>{`Requested: ${row.requested}`}</div> : null}
              <div>{`In use: ${row.inUse}`}</div>
              {row.reason !== undefined ? <div>{`Reason: ${row.reason}`}</div> : null}
              {row.keptFrom !== undefined ? <div>{`Kept from ${row.keptFrom} when you chose a palette without a preset`}</div> : null}
            </dl>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function ConfirmDialog({
  dialog,
  refEl,
  titleId,
  onConfirm,
  onCancel,
}: {
  dialog: Dialog;
  refEl: React.RefObject<HTMLDivElement | null>;
  titleId: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { plan } = dialog;
  const count = plan.rows.length;
  const reapply = plan.action === "reapply";
  const title = reapply ? `Reset to ${dialog.palette}` : plan.title;
  return (
    <div
      ref={refEl}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onCancel();
        }
      }}
      className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <h4 id={titleId} className="font-medium">{`${title}?`}</h4>
      {dialog.changed === null ? null : (
        <p className="text-destructive">{`${dialog.changed === "theme" ? "The theme" : "Your edits"} changed since this opened. Check the list again.`}</p>
      )}
      <p className="text-muted-foreground">
        {reapply
          ? count === 0
            ? `Fetches ${dialog.palette} again. You have no edits to clear.`
            : `Fetches ${dialog.palette} again and clears your ${count} edit${count === 1 ? "" : "s"} to it. Your personal choices stay.`
          : `Resets ${count} setting${count === 1 ? "" : "s"}:`}
      </p>
      {count > 0 ? (
        <ul className="flex flex-col gap-0.5">
          {plan.rows.map((row) => (
            <li key={row.path}>{`${row.label}: ${row.inUse} → ${row.reset?.revealed ?? row.themeValue}`}</li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Button size="sm" onClick={onConfirm} disabled={dialog.checking}>
          {reapply ? title : `Reset ${count} setting${count === 1 ? "" : "s"}`}
        </Button>
        <Button variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
