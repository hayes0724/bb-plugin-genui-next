// The plugin's settings area: Theme first, then a detail view per feature,
// inside the one settings section BB shows on the plugin's page. BB stacks
// sections and gives them no navigation, so the area keeps its own.
//
// Navigation is a tab list with one Tab stop: arrows move and activate
// (wrapping), Home and End go to the ends, and focus stays on the tab. When
// the tabs no longer fit the width the area has (a narrow window, 200% zoom,
// BB's rail open), a native select labelled "Settings section" replaces them;
// only one of the two is ever rendered. The active view survives the swap,
// and focus moves to the new control only if it was in the old one.
//
// A Theme row's Edit opens its owner at that setting's control (the editors
// mark each control's field with `data-gnx-leaf`) and offers Back to Theme,
// which restores the Theme view's filter, groups and row.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "../../components/ui/button";
import { ShellContext, type DetailView, type ShellContextValue, type ThemeMemory } from "./context";

const FOCUSABLE = 'input:not([type="hidden"]), select, textarea, button, [role="checkbox"], [role="switch"], [role="slider"], [tabindex]:not([tabindex="-1"])';

/** How long Edit waits for the owning view to draw the control. */
export const FOCUS_WAIT_MS = 10_000;

const attr = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

export function SettingsShell({ views }: { views: readonly DetailView[] }) {
  const ids = useId();
  const first = views[0]!.id;
  const [active, setActive] = useState(first);
  const [origin, setOrigin] = useState<{ viewId: string; path: string } | null>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const memory = useRef<ThemeMemory | null>(null);
  const nav = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLSelectElement>(null);
  const tabs = useRef(new Map<string, HTMLButtonElement>());
  const panel = useRef<HTMLDivElement>(null);
  const narrowNow = useRef(false);
  const focusToNav = useRef(false);

  const tabId = (id: string) => `${ids}-tab-${id}`;
  const panelId = `${ids}-panel`;

  // ---- Width: tabs, or the picker -------------------------------------------------
  useLayoutEffect(() => {
    const box = nav.current;
    const probe = measure.current;
    if (box === null || probe === null || typeof ResizeObserver === "undefined") return;
    const check = () => {
      const next = probe.scrollWidth > box.clientWidth;
      if (next === narrowNow.current) return;
      focusToNav.current = box.contains(document.activeElement);
      narrowNow.current = next;
      setNarrow(next);
    };
    const observer = new ResizeObserver(check);
    observer.observe(box);
    observer.observe(probe);
    check();
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!focusToNav.current) return;
    focusToNav.current = false;
    (narrow ? picker.current : tabs.current.get(active))?.focus();
    // Only the swap moves focus; a view change does not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [narrow]);

  // ---- Choosing a view ------------------------------------------------------------
  const choose = useCallback((id: string) => {
    setActive(id);
    setOrigin(null);
    setReturnFocus(false);
  }, []);

  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = views.findIndex((view) => view.id === active);
    const keys: Record<string, number> = {
      ArrowRight: (index + 1) % views.length,
      ArrowLeft: (index - 1 + views.length) % views.length,
      Home: 0,
      End: views.length - 1,
    };
    const next = keys[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const id = views[next]!.id;
    choose(id);
    tabs.current.get(id)?.focus();
  };

  // ---- Theme row → owning view → back --------------------------------------------
  const openAt = useCallback((viewId: string, path: string, value: ThemeMemory) => {
    memory.current = value;
    setOrigin({ viewId, path });
    setReturnFocus(false);
    setActive(viewId);
  }, []);

  const back = () => {
    setOrigin(null);
    setReturnFocus(true);
    setActive(first);
  };

  // Focuses the setting's control once the owning view has drawn it.
  useEffect(() => {
    const root = panel.current;
    if (origin === null || active !== origin.viewId || root === null) return;
    const find = () => root.querySelector(`[data-gnx-leaf=${attr(origin.path)}]`)?.querySelector<HTMLElement>(FOCUSABLE) ?? null;
    const place = () => {
      const control = find();
      if (control === null) return false;
      control.focus();
      return true;
    };
    if (place()) return;
    const observer = new MutationObserver(() => {
      if (place()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    const timer = setTimeout(() => observer.disconnect(), FOCUS_WAIT_MS);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [origin, active]);

  const remember = useCallback((value: ThemeMemory) => {
    memory.current = value;
  }, []);
  const restored = useCallback(() => setReturnFocus(false), []);
  const context = useMemo<ShellContextValue>(
    () => ({
      views,
      openAt,
      memory: memory.current === null ? null : { value: memory.current, focus: returnFocus },
      remember,
      restored,
    }),
    // memory.current is read when the active view changes, which is when a view mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [views, openAt, remember, restored, returnFocus, active],
  );

  const view = views.find((candidate) => candidate.id === active) ?? views[0]!;
  const View = view.component;
  const tabClass =
    "whitespace-nowrap rounded-md px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground aria-selected:bg-state-active aria-selected:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

  return (
    <ShellContext.Provider value={context}>
      <div className="flex flex-col gap-4">
        <div ref={nav} data-gnx-nav="" className="relative overflow-hidden">
          {/* The tabs' natural width, measured against the width available. Never exposed. */}
          <div ref={measure} data-gnx-nav-measure="" aria-hidden="true" inert className="invisible absolute left-0 top-0 flex w-max gap-1">
            {views.map((entry) => (
              <span key={entry.id} className={tabClass}>
                {entry.label}
              </span>
            ))}
          </div>
          {narrow ? (
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">
              Settings section
              <select
                ref={picker}
                value={active}
                onChange={(event) => choose(event.target.value)}
                className="h-9 w-full rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {views.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div role="tablist" aria-label="Settings section" onKeyDown={onTabKey} className="flex gap-1 border-b border-border/60 pb-2">
              {views.map((entry) => {
                const selected = entry.id === active;
                return (
                  <button
                    key={entry.id}
                    ref={(element) => {
                      if (element === null) tabs.current.delete(entry.id);
                      else tabs.current.set(entry.id, element);
                    }}
                    type="button"
                    role="tab"
                    id={tabId(entry.id)}
                    aria-selected={selected}
                    aria-controls={panelId}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => choose(entry.id)}
                    className={tabClass}
                  >
                    {entry.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <div
          ref={panel}
          id={panelId}
          data-gnx-view={view.id}
          {...(narrow ? { role: "region", "aria-label": view.label } : { role: "tabpanel", "aria-labelledby": tabId(view.id) })}
          className="flex flex-col gap-3"
        >
          {origin !== null && origin.viewId === view.id ? (
            <Button variant="ghost" size="sm" className="self-start" onClick={back}>
              Back to Theme
            </Button>
          ) : null}
          {view.description === undefined ? null : <p className="text-xs leading-snug text-muted-foreground">{view.description}</p>}
          <div data-gnx-view-body="">
            <View key={view.id} />
          </div>
        </div>
      </div>
    </ShellContext.Provider>
  );
}
