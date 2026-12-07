// A component's preview in the manager: each example drawn by the real fence
// renderer against the preview's own active set (genui.manager.preview),
// with no place, so nothing a person does in it is kept. App side.
//
// An inactive component's sample is labelled "Preview if enabled", so it is
// never mistaken for what replies can use now.
import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { createActiveStore } from "./active-store";
import { FencePreview } from "./fence/fence";
import { buildFenceLibrary } from "./fence/library";
import type { PreviewAnswer } from "./manager-preview";
import type { rpcContract } from "./server";

export type PreviewTarget = { id: string } | { definition: unknown } | { sample: "style" };

/** Fetches and draws a preview; `refresh` changes when what it shows may have (a style edit, a save). */
export function ComponentPreview({ target, refresh }: { target: PreviewTarget; refresh?: unknown }) {
  const rpc = useRpc<typeof rpcContract>();
  const [answer, setAnswer] = useState<PreviewAnswer | null>(null);
  const [failed, setFailed] = useState(false);
  const request = JSON.stringify(target);
  useEffect(() => {
    let live = true;
    setFailed(false);
    rpc.call("genui.manager.preview", JSON.parse(request)).then(
      (next) => live && setAnswer(next as PreviewAnswer),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [rpc, request, refresh]);
  return <PreviewBody answer={answer} failed={failed} />;
}

/** What a preview answer draws: its examples, or the definition's issues. */
export function PreviewBody({ answer, failed }: { answer: PreviewAnswer | null; failed: boolean }) {
  const store = useMemo(() => {
    if (answer === null || !answer.ok) return null;
    const made = createActiveStore(buildFenceLibrary);
    made.admit(answer.answer);
    return made;
  }, [answer]);

  if (failed) return <p className="text-sm text-muted-foreground">Couldn’t load the preview.</p>;
  if (answer === null) return <p className="text-sm text-muted-foreground" aria-busy="true">Loading preview…</p>;
  if (!answer.ok) return <IssueList issues={answer.issues} />;
  return (
    <div data-gnx-manager-preview="" className="flex flex-col gap-3">
      <p className="text-xs font-medium text-muted-foreground">{answer.active ? "Preview" : "Preview if enabled"}</p>
      {answer.examples.map((example, i) => (
        <figure key={i} className="flex flex-col gap-1">
          <figcaption className="text-xs text-muted-foreground">{example.title}</figcaption>
          {example.code === null || store === null ? (
            <p className="text-sm text-muted-foreground">This example can’t be drawn: {example.reason}.</p>
          ) : (
            <>
              <FencePreview code={example.code} store={store} />
              <details>
                <summary className="cursor-pointer text-xs text-muted-foreground">Example source</summary>
                <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">{example.code}</pre>
              </details>
            </>
          )}
        </figure>
      ))}
    </div>
  );
}

/** Catalog issues, each with its code and where it is; selectable for correction. */
export function IssueList({ issues, label = "Problems" }: { issues: ReadonlyArray<{ code: string; path: string; message: string }>; label?: string }) {
  return (
    <div role="alert" className="flex flex-col gap-1">
      <p className="text-sm font-medium text-destructive">{label}</p>
      <ul data-gnx-manager-issues="" className="flex flex-col gap-1 text-sm">
        {issues.map((issue, i) => (
          <li key={i} className="select-text">
            <code className="text-xs">{issue.code}</code>
            {issue.path === "" ? null : (
              <>
                {" at "}
                <code className="text-xs">{issue.path}</code>
              </>
            )}
            {": "}
            {issue.message}
          </li>
        ))}
      </ul>
    </div>
  );
}
