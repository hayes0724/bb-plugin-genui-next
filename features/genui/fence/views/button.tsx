// The interactive pack's Button: a pick that stages an answer in the
// thread's message box, and never sends it. App side.
//
// A native toggle button with BB's outline look. It is pressed while its
// answer is the fence's staged pick (the answers store, for this fence's key
// and code), and disabled while the fence streams and after the fold; the
// card, not the button, then says what was submitted, so the summary keeps
// normal contrast. The fence's buttons are not a radio group:
// each toggles, and picking another moves the press. Its outcome is said in
// the card's polite status line, which `aria-describedby` points at.
import { useContext, useSyncExternalStore } from "react";
import { cn } from "../../../../lib/utils";
import { buttonVariants } from "../../../../components/ui/button";
import { answersStore, readSent } from "../../answers/live";
import { FenceActionContext } from "../actions";
import { FencePlaceContext, NodePlaceContext } from "../fence-state";
import { CONTROL_BORDER, CONTROL_RADIUS, lookAttribute, valueOf } from "../look";
import type { ViewProps } from "../views";

const textOf = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** The look of every answer button and of the no-composer offer's actions. */
export const ANSWER_BUTTON_CLASS = cn(
  buttonVariants({ variant: "outline", size: "sm" }),
  "h-auto min-h-8 max-w-full whitespace-normal py-1 text-left focus-visible:ring-2",
  "aria-pressed:border-foreground/40 aria-pressed:bg-state-active aria-pressed:text-foreground",
);

export function ButtonView({ props, look }: ViewProps) {
  // The fence has held both to their bounds already (bounds.ts), joined or not.
  const label = textOf(props.label);
  const answer = textOf(props.answer) || label;
  const place = useContext(FencePlaceContext);
  const actions = useContext(FenceActionContext);
  const node = useContext(NodePlaceContext);
  useSyncExternalStore(answersStore.subscribe, answersStore.getVersion);

  const staged = place !== null && actions !== null ? answersStore.staged(actions.threadId, place.key, place.code) : null;
  const sent = place !== null ? readSent(place.memory, place.key, place.code) : null;
  const folded = sent !== null && staged === null;
  // This Button, by its place in the program: another with the same answer is not pressed with it.
  const mine = (pick: { source: string | null; text: string } | null) => pick !== null && node !== null && pick.source === node.componentId && pick.text === answer;
  const pressed = mine(staged);
  const disabled = place === null || actions === null || node === null || folded || answer === "";

  return (
    <button
      type="button"
      data-gnx-fence-view="interactive.button"
      data-gnx-look={lookAttribute(look)}
      data-gnx-answer-state={folded ? (mine(sent) ? "sent" : "folded") : pressed ? "staged" : "idle"}
      aria-pressed={pressed}
      aria-describedby={actions?.statusId}
      disabled={disabled}
      onClick={() => {
        if (!disabled) actions.raise(node, "answer", { text: answer });
      }}
      className={cn(ANSWER_BUTTON_CLASS, CONTROL_RADIUS[valueOf(look, "radius")], CONTROL_BORDER[valueOf(look, "border")])}
    >
      {label}
    </button>
  );
}
