// When one type may stand in for another. This is the only such rule: the
// compatibility check, recipe projections and anything later that accepts one
// declared type in place of another go through it.
// Shared by the server and the app bundle.
//
// THE RULE. `fitIssue(giver, receiver, read)` is null exactly when every value
// the giver's validator accepts is accepted by the receiver's validator reading
// with `read`, and both types are written the same way in a reply:
//
// - The same kind at every level. A string stays a string, an enum an enum, a
//   single slot stays single and a list slot stays a list. There is no implicit
//   wrapping of one child into a list.
// - string: the giver's maxLength is no larger. number: the receiver's bounds
//   contain the giver's, and an integer receiver needs an integer giver. enum:
//   the giver's values are among the receiver's. array: maxItems no larger and
//   the items fit. slot: maxItems no larger, and if the receiver restricts which
//   contracts it takes, the giver takes only those.
// - Fields (of objects, payloads and members): a field the receiver requires is
//   one the giver always has; a field the giver may omit is optional for the
//   receiver; each shared field fits. A giver field the receiver does not
//   declare is refused when read strictly and ignored when read by name. Read
//   by name, every field the receiver declares must still be declared by the
//   giver, optional ones included; otherwise the rule would not be transitive
//   (drop an optional field, then bring it back as another type).
//
// The rule is transitive in every direction: if A → B and B → C fit, A → C
// fits, so a chain of compatible revisions never reaches what a direct update
// would refuse.
//
// DIRECTIONS. Each position says which way its values travel. `upstream` is
// where a reply writes (an old revision, or a recipe's own prop); `downstream` is
// the component side (the new revision, or the recipe's target prop).
//
// - "in": props, slots, style values and recipe projections. The reply gives,
//   the component receives and reads strictly: fit(upstream → downstream).
// - "out": action payloads. The component gives, the reply receives and reads
//   by name: fit(downstream → upstream, named). A revision may narrow fields and
//   add new ones; it keeps every field an older revision declared.
// - "both": state-bound props. The view writes the value back into reply state
//   that other calls read, so it must fit strictly in each direction.
import type { Field, PropType } from "./schema";
import type { ReadMode } from "./signature";

export type Flow = "in" | "out" | "both";

/** A typed position that may be absent: a prop, a field or a payload field. */
export interface Member {
  name: string;
  type: PropType;
  optional: boolean;
}

function kindOf(type: PropType): string {
  if (type.type === "slot") return type.multiple ? "list slot" : "single slot";
  return type.type;
}

/** Null when `giver` can stand in for `receiver`; otherwise the first reason it cannot. */
export function fitIssue(giver: PropType, receiver: PropType, read: ReadMode): string | null {
  if (kindOf(giver) !== kindOf(receiver)) return `changed shape: ${kindOf(giver)} → ${kindOf(receiver)}`;
  switch (giver.type) {
    case "string": {
      const r = receiver as typeof giver;
      return giver.maxLength > r.maxLength ? `takes at most ${r.maxLength} characters, not ${giver.maxLength}` : null;
    }
    case "number": {
      const r = receiver as typeof giver;
      if (r.integer && !giver.integer) return "takes only integers";
      if (r.min !== undefined && (giver.min === undefined || giver.min < r.min)) return `takes nothing below ${r.min}`;
      if (r.max !== undefined && (giver.max === undefined || giver.max > r.max)) return `takes nothing above ${r.max}`;
      return null;
    }
    case "boolean":
      return null;
    case "enum": {
      const r = receiver as typeof giver;
      const missing = giver.values.find((v) => !r.values.includes(v));
      return missing === undefined ? null : `does not take ${JSON.stringify(missing)}`;
    }
    case "array": {
      const r = receiver as typeof giver;
      if (giver.maxItems > r.maxItems) return `takes at most ${r.maxItems} items, not ${giver.maxItems}`;
      const inner = fitIssue(giver.items, r.items, read);
      return inner && `items ${inner}`;
    }
    case "object":
      return fieldsFitIssue(giver.fields, (receiver as typeof giver).fields, read);
    case "slot": {
      const r = receiver as typeof giver;
      if (giver.multiple && giver.maxItems! > r.maxItems!) return `takes at most ${r.maxItems} children, not ${giver.maxItems}`;
      if (!r.accepts) return null;
      if (!giver.accepts) return `takes only ${r.accepts.join(", ")}`;
      const missing = giver.accepts.find((id) => !r.accepts!.includes(id));
      return missing === undefined ? null : `does not take ${missing}`;
    }
  }
}

/** Null when a member given as `giver` can be received as `receiver`. */
export function memberFitIssue(giver: Member, receiver: Member, read: ReadMode): string | null {
  if (giver.optional && !receiver.optional) return "may be omitted but is required";
  return fitIssue(giver.type, receiver.type, read);
}

/** Null when an object with the giver's fields is accepted by the receiver's. */
export function fieldsFitIssue(giver: readonly Field[], receiver: readonly Field[], read: ReadMode): string | null {
  const given = new Map(giver.map((f) => [f.name, f]));
  for (const field of receiver) {
    const g = given.get(field.name);
    if (!g) {
      if (!field.optional) return `field ${field.name} is required but never given`;
      // Read by name, a declared field stays declared: dropped now, it could
      // return later as another type that the oldest readers never expected.
      if (read === "named") return `field ${field.name} is declared by the reader and no longer given`;
      continue;
    }
    const issue = memberFitIssue(g, field, read);
    if (issue) return `field ${field.name} ${issue}`;
  }
  if (read === "strict") {
    const declared = new Set(receiver.map((f) => f.name));
    const extra = giver.find((f) => !declared.has(f.name));
    if (extra) return `field ${extra.name} is not accepted`;
  }
  return null;
}

/**
 * Null when values can travel between an upstream and a downstream member in
 * the given direction (see DIRECTIONS above).
 */
export function flowIssue(upstream: Member, downstream: Member, flow: Flow): string | null {
  switch (flow) {
    case "in":
      return memberFitIssue(upstream, downstream, "strict");
    case "out":
      return memberFitIssue(downstream, upstream, "named");
    case "both":
      return memberFitIssue(upstream, downstream, "strict") ?? memberFitIssue(downstream, upstream, "strict");
  }
}

/** A payload as one member, so it flows like any other value. */
export function payloadMember(name: string, payload: readonly Field[]): Member {
  return { name, type: { type: "object", fields: [...payload] }, optional: false };
}
