// Generative UI → Remembered card data: forgets what cards in replies keep
// in this browser (fence/fence-memory.ts): their settled heights and the
// values set in them. A sent answer is kept, so an answered card stays
// answered and cannot be answered twice. One button opens an inline
// confirmation; Clear runs clearAll, which reaches the other open windows
// too. A finished clear says how many cards were forgotten (status); one
// storage did not let finish says what is left and points back to the
// button (alert). Cards on screen remount with their starting values
// (fence.tsx keys each program on the clear count).
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { fenceMemory, type ClearResult, type FenceMemory } from "./fence/fence-memory";

export const CLEAR_HEADING = "Remembered card data";
export const CLEAR_HINT = "Cards in replies remember their size and the values you set in them, such as a slider’s position, in this browser.";
export const CLEAR_ACTION = "Clear remembered card data";
export const CLEAR_CONFIRM_BODY =
  "This clears remembered card sizes and values across this browser’s open BB windows. Cards on screen return to their starting values. Answered cards stay answered, and messages you already sent stay in the thread. This can’t be undone.";
const RETRY = "Clear again to try once more.";

const cardsText = (n: number) => `${n} card${n === 1 ? "" : "s"}`;

/** What the section says after a finished clear. */
export const clearedText = (cards: number): string => (cards === 0 ? "No card data was remembered." : `Cleared remembered data for ${cardsText(cards)}.`);

/** What the section says after a clear storage did not let finish, or null for a finished one. */
export function unfinishedText(result: ClearResult): string | null {
  if (result.outcome === "incomplete") {
    return result.remaining === null
      ? `Couldn’t reach this browser’s storage, so remembered card data may still be there. ${RETRY}`
      : `Couldn’t remove remembered data for ${cardsText(result.remaining)} from this browser’s storage. ${RETRY}`;
  }
  if (result.outcome === "unannounced") {
    return `Cleared here, but other open BB windows weren’t told, so they may show old values until they reload. ${RETRY}`;
  }
  return null;
}

export function ClearMemorySection({ memory = fenceMemory }: { memory?: FenceMemory }) {
  const ids = useId();
  const [confirming, setConfirming] = useState(false);
  const [result, setResult] = useState<ClearResult | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);

  // Opening focuses the confirmation; closing it (Clear, Cancel, Escape) focuses the button again.
  const opened = useRef(false);
  useEffect(() => {
    if (confirming) dialog.current?.focus();
    else if (opened.current) opener.current?.focus();
    opened.current = confirming;
  }, [confirming]);

  const close = () => setConfirming(false);
  const clear = () => {
    setResult(memory.clearAll());
    close();
  };

  const unfinished = result === null ? null : unfinishedText(result);
  return (
    <section aria-labelledby={`${ids}-heading`} className="flex flex-col gap-2 border-t border-border pt-6">
      <h3 id={`${ids}-heading`} className="text-sm font-semibold text-foreground">
        {CLEAR_HEADING}
      </h3>
      <p id={`${ids}-hint`} className="text-xs text-muted-foreground">
        {CLEAR_HINT}
      </p>
      {confirming ? (
        <div
          ref={dialog}
          role="dialog"
          aria-labelledby={`${ids}-confirm`}
          aria-describedby={`${ids}-confirm-body`}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              close();
            }
          }}
          className="flex flex-col gap-2 rounded-md border border-border bg-card p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <h4 id={`${ids}-confirm`} className="font-medium">{`${CLEAR_ACTION}?`}</h4>
          <p id={`${ids}-confirm-body`} className="text-muted-foreground">
            {CLEAR_CONFIRM_BODY}
          </p>
          <div className="flex gap-2">
            <Button variant="destructive" size="sm" onClick={clear}>
              Clear
            </Button>
            <Button variant="outline" size="sm" onClick={close}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div>
          <Button
            ref={opener}
            variant="outline"
            size="sm"
            aria-describedby={`${ids}-hint`}
            onClick={() => {
              setResult(null);
              setConfirming(true);
            }}
          >
            {CLEAR_ACTION}
          </Button>
        </div>
      )}
      <p role="status" className="text-xs text-muted-foreground">
        {result?.outcome === "cleared" ? clearedText(result.cards) : ""}
      </p>
      {result === null || unfinished === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {unfinished}
        </p>
      )}
    </section>
  );
}
