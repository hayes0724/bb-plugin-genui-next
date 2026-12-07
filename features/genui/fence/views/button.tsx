// The interactive pack's Button: a pick that stages an answer in the
// thread's message box, and never sends it. App side.
//
// A native toggle button with BB's outline look. It is pressed while its
// answer is the fence's staged pick (the answers store, for this fence's key
// and code), disabled while the fence streams and after the fold, and the
// sent one then reads "Sent". The fence's buttons are not a radio group:
// each toggles, and picking another moves the press. Its outcome is said in
// the card's polite status line, which `aria-describedby` points at.
import { useContext, useSyncExternalStore } from "react";
import { cn } from "../../../../lib/utils";
import { buttonVariants } from "../../../../components/ui/button";
import { answersStore, readSent } from "../../answers/live";
import { FenceActionContext } from "../actions";
import { FencePlaceContext, NodePlaceContext } from "../fence-state";
import { cutText } from "../prop-types";
import type { ViewProps } from "../views";

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** The look of every answer button and of the no-composer offer's actions. */
export const ANSWER_BUTTON_CLASS = cn(
  buttonVariants({ variant: "outline", size: "sm" }),
  "h-auto min-h-8 max-w-full whitespace-normal py-1 text-left focus-visible:ring-2",
  "aria-pressed:border-foreground/40 aria-pressed:bg-state-active aria-pressed:text-foreground",
);

export function ButtonView({ props }: ViewProps) {
  // A joined answer moves with the card's state; past its bound it is cut, never refused.
  const label = cutText(textOf(props.label), 80);
  const answer = cutText(textOf(props.answer) || label, 500);
  const place = useContext(FencePlaceContext);
  const actions = useContext(FenceActionContext);
  const node = useContext(NodePlaceContext);
  useSyncExternalStore(answersStore.subscribe, answersStore.getVersion);

  const staged = place !== null && actions !== null ? answersStore.staged(actions.threadId, place.key, place.code) : null;
  const sent = place !== null ? readSent(place.memory, place.key, place.code) : null;
  const folded = sent !== null && staged === null;
  const pressed = staged !== null && staged === answer;
  const disabled = place === null || actions === null || node === null || folded || answer === "";

  return (
    <button
      type="button"
      data-gnx-fence-view="interactive.button"
      data-gnx-answer-state={folded ? (sent === answer ? "sent" : "folded") : pressed ? "staged" : "idle"}
      aria-pressed={pressed}
      aria-describedby={actions?.statusId}
      disabled={disabled}
      onClick={() => {
        if (!disabled) actions.raise(node.contract, "answer", { text: answer });
      }}
      className={ANSWER_BUTTON_CLASS}
    >
      <span>{label}</span>
      {folded && sent === answer ? (
        <span data-gnx-answer-sent="" className="text-xs text-muted-foreground">
          Sent
        </span>
      ) : null}
    </button>
  );
}
