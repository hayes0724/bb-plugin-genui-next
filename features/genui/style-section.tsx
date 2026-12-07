// Settings → Generative UI → Style: the shared style settings every component
// uses, and one component's own. App side.
//
// - Each shared setting is a labelled radio group. The checked choice is the
//   effective value; the preset's value is marked "Theme" when the preset
//   supplies it, otherwise the fallback is marked "Default". Reset to theme
//   shows only when the person has their own value.
// - Per component, a select per setting the component supports. Its first
//   choice is what it inherits; with an override it reads "Remove override
//   (…)". Radius `inherit` ("Follow BB radius") is a value of its own.
// - Each change is one write (`genui.style.set`) against the revision shown.
//   A refused one says so and shows what is saved.
// - Under the shared settings, a sample (a card holding text, a slider and a
//   button) drawn with the saved style, so each change shows where it lands;
//   a component's own value wins over the shared one in it too.
// - The preview under a chosen component draws it with the saved style.
import { useId, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "../../components/ui/button";
import { RadioGroup } from "../../components/ui/radio-group";
import { APPEARANCE_CHANGED_CHANNEL } from "../appearance/model";
import { createSyncedSource, useSyncedRead } from "../shared/synced-read";
import { ComponentPreview } from "./component-preview";
import type { ManagerAnswer } from "./manager";
import { componentChoices, LEAF_TITLES, sharedChoices } from "./manager-model";
import type { StyleResult } from "./manager-rpc";
import { STYLE_LEAF_NAMES, type StyleLeaf } from "./schema";
import type { rpcContract } from "./server";

const source = createSyncedSource<ManagerAnswer>();
const SELECT = "h-9 rounded-md border border-input bg-transparent px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const SAMPLE = { sample: "style" } as const;
const STALE = "Style changed in another window, so this change was not saved. Here is what is saved now.";

export function StyleSection() {
  const rpc = useRpc<typeof rpcContract>();
  const ids = useId();
  const [answer, setAnswer] = useState<ManagerAnswer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [component, setComponent] = useState("");
  const read = () => rpc.call("genui.manager", null) as Promise<ManagerAnswer>;
  useSyncedRead({ source, channel: APPEARANCE_CHANGED_CHANNEL, read, apply: setAnswer });

  const styled = useMemo(() => (answer === null ? [] : answer.components.filter((row) => row.style.length > 0)), [answer]);
  const chosen = styled.find((row) => row.id === component) ?? null;

  if (answer === null) {
    return (
      <Shell ids={ids}>
        <p className="text-sm text-muted-foreground" aria-busy="true">
          Loading style…
        </p>
      </Shell>
    );
  }

  const write = async (leaf: StyleLeaf, value: string | null, id?: string) => {
    setError(null);
    const done = (await rpc.call("genui.style.set", {
      expected: { epoch: answer.stamp.epoch, revision: answer.stamp.revision },
      leaf,
      value,
      ...(id === undefined ? {} : { component: id }),
    })) as StyleResult;
    if (!done.ok) {
      setError(done.code === "conflict" ? STALE : done.message);
      setAnswer(await read());
    }
  };

  return (
    <Shell ids={ids}>
      <div className="flex flex-col gap-3">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Shared</h4>
        {STYLE_LEAF_NAMES.map((leaf) => {
          const cell = answer.style.shared[leaf];
          return (
            <div key={leaf} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-x-3">
              <span id={`${ids}-${leaf}`} className="text-sm text-foreground sm:w-32 sm:shrink-0">
                {LEAF_TITLES[leaf]}
              </span>
              <RadioGroup label={LEAF_TITLES[leaf]} value={cell.value} options={sharedChoices(leaf, cell)} onChange={(value) => void write(leaf, value)} />
              {cell.own ? (
                <Button variant="link" size="sm" className="h-auto self-start px-0 sm:self-auto" aria-label={`${LEAF_TITLES[leaf]}: reset to ${cell.theme === null ? "the default" : "the theme"}`} onClick={() => void write(leaf, null)}>
                  {cell.theme === null ? "Reset to default" : "Reset to theme"}
                </Button>
              ) : null}
            </div>
          );
        })}
        <div data-gnx-style-sample="">
          <ComponentPreview target={SAMPLE} refresh={answer.seq} />
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Per component</h4>
        {styled.length === 0 ? (
          <p className="text-sm text-muted-foreground">No installed component has style settings of its own.</p>
        ) : (
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">
            Component
            <select value={component} onChange={(event) => setComponent(event.target.value)} className={`${SELECT} w-full`}>
              <option value="">Choose a component</option>
              {styled.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.library} / {row.alias}
                </option>
              ))}
            </select>
          </label>
        )}
        {chosen === null ? null : (
          <div className="flex flex-col gap-2">
            {chosen.style.map((leaf) => {
              const choices = componentChoices(leaf, answer.style.shared[leaf], answer.style.perComponent[chosen.id]?.[leaf]);
              return (
                <label key={leaf} className="flex flex-col gap-1 text-sm text-foreground sm:flex-row sm:items-center sm:gap-x-3">
                  <span className="sm:w-32 sm:shrink-0">{LEAF_TITLES[leaf]}</span>
                  <select value={choices.value} onChange={(event) => void write(leaf, event.target.value === "" ? null : event.target.value, chosen.id)} className={`${SELECT} w-full sm:w-auto sm:min-w-0`}>
                    {choices.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
            <div data-gnx-style-component="">
              <ComponentPreview target={{ id: chosen.id }} refresh={answer.seq} />
            </div>
          </div>
        )}
      </div>
      {error === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </Shell>
  );
}

function Shell({ ids, children }: { ids: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={`${ids}-heading`} data-gnx-style="" className="flex flex-col gap-4 border-t border-border pt-6">
      <h3 id={`${ids}-heading`} className="text-sm font-semibold text-foreground">
        Style
      </h3>
      {children}
    </section>
  );
}
