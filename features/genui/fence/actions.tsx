// A fence's action dispatcher. App side.
//
// A view raises `(node, action, payload)`, where the node is its contract
// and its place in the program, and the dispatcher checks, in
// order, at the moment of the click:
//
// 1. the fence has settled (it has a place), since while it streams the
//    program may still change under a pick;
// 2. the window's current active set still makes the contract callable, and
//    the contract still declares the action. A node a recipe draws has the
//    chain from the recipe down as its contract; it must have been drawn
//    under the current set's library key (so every recipe above it, and its
//    place in their templates, are what the set draws now), and then the
//    last contract in the chain is the one checked;
// 3. the payload parses against the action's declared fields.
//
// Only then does it hand the action to its handler. The one handler is
// `answer`, which goes to the answers store. Without a thread composer on
// screen, the card offers to copy the answer or open the thread instead.
// Nothing here sends, submits or makes a request, and a throw becomes a note
// in the card.
import { createContext } from "react";
import { z } from "zod";
import { libraryKeyOf, type ActiveSetAnswer } from "../active-answer";
import type { AnswersStore, PickOutcome } from "../answers/store";
import type { FencePlace, NodePlace } from "./fence-state";
import { zodOf } from "./vocabulary";

export type RaiseOutcome = PickOutcome | "streaming" | "refused";

export interface RaiseDeps {
  place: FencePlace | null;
  threadId: string;
  /** The window's active set as it is now. */
  answer(): ActiveSetAnswer | null;
  store: Pick<AnswersStore, "pick" | "say">;
  /** Show the copy and open-thread offer for this text. */
  offer(text: string): void;
}

const payloadSchema = (fields: ActiveSetAnswer["callable"][number]["actions"][number]["payload"]) =>
  z.strictObject(Object.fromEntries(fields.map((f) => [f.name, f.optional ? zodOf(f.type).optional() : zodOf(f.type)])));

/** `node` is the view that raised the action: its contract, and its place in the program. */
export function raiseAction(deps: RaiseDeps, node: NodePlace, action: string, payload: unknown): RaiseOutcome {
  const { contract } = node;
  const { place } = deps;
  if (place === null) return "streaming";
  const refuse = (kind: "refused" | "failed" = "refused") => {
    deps.store.say(place.key, place.code, kind);
    return kind;
  };
  try {
    const current = deps.answer();
    const chain = contract.split(">");
    if (chain.length > 1 && (current === null || node.libraryKey === undefined || node.libraryKey !== libraryKeyOf(current))) return refuse();
    const own = chain[chain.length - 1];
    const entry = current?.callable.find((c) => c.id === own);
    const declared = entry?.actions.find((a) => a.name === action);
    if (declared === undefined) return refuse();
    const parsed = payloadSchema(declared.payload).safeParse(payload);
    if (!parsed.success) return refuse();
    if (action !== "answer" || typeof parsed.data.text !== "string") return refuse();
    const text = parsed.data.text;
    const outcome = deps.store.pick(deps.threadId, { fenceKey: place.key, code: place.code, source: node.componentId, text });
    if (outcome === "no-composer") {
      deps.offer(text);
      deps.store.say(place.key, place.code, "no-composer");
    }
    return outcome;
  } catch {
    return refuse("failed");
  }
}

/** What a view in a rendered fence can do: raise an action, and point at the card's status line. */
export interface FenceActions {
  raise(node: NodePlace, action: string, payload: unknown): RaiseOutcome;
  /** The thread the fence's message belongs to. */
  threadId: string;
  /** The id of the card's polite status line, for `aria-describedby`. */
  statusId: string;
}

export const FenceActionContext = createContext<FenceActions | null>(null);
