// Whether a new revision of a contract keeps every reply written against the
// old one valid. Shared by the server and the app bundle.
//
// Compatible: the same alias; the old props in the same order and names; new
// props only at the end and optional; every old action, state binding and style
// token still present. Each surviving position is checked with the one rule in
// `flow.ts`, in the direction its values travel: props and style values flow
// in (old → new), action payloads flow out (new → old, read by name) and
// state-bound props flow both ways. Anything else needs a new major (a new
// contract ID) and a new alias. Implementation, purpose, tags, examples and
// dependencies may change freely; the catalog checks dependencies separately.
import { flowIssue, payloadMember, type Flow, type Member } from "./flow";
import type { CatalogIssue } from "./issues";
import type { Descriptor, StyleToken } from "./schema";

/** A style token's stored value, as a member that flows in. */
function tokenMember(token: StyleToken): Member {
  return {
    name: token.token,
    // Kinds without fixed values compare by kind alone; an enum by its values.
    type: token.values ? { type: "enum", values: token.values } : { type: "string", maxLength: 1 },
    optional: false,
  };
}

export function checkCompatibility(prev: Descriptor, next: Descriptor): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const contractId = next.id;
  const incompatible = (path: string, message: string) =>
    issues.push({ code: "incompatible-change", contractId, path, message: `${contractId}: ${message}; publish a new major with a new alias` });

  if (prev.alias !== next.alias) {
    issues.push({
      code: "alias-changed",
      contractId,
      path: "alias",
      message: `${contractId} is ${prev.alias}; its alias cannot become ${next.alias}`,
    });
  }

  prev.props.forEach((old, i) => {
    const now = next.props[i];
    const path = `props[${i}]`;
    if (!now) return incompatible(path, `prop ${old.name} was removed`);
    if (now.name !== old.name) return incompatible(path, `position ${i} was ${old.name} and is now ${now.name}`);
    const flow: Flow = prev.stateBindings.includes(old.name) ? "both" : "in";
    const issue = flowIssue(old, now, flow);
    if (issue) incompatible(path, `${flow === "both" ? "state-bound prop" : "prop"} ${old.name} ${issue}`);
  });
  next.props.slice(prev.props.length).forEach((added, j) => {
    if (!added.optional) incompatible(`props[${prev.props.length + j}]`, `new prop ${added.name} must be optional`);
  });

  const actions = new Map(next.actions.map((a) => [a.name, a]));
  for (const old of prev.actions) {
    const now = actions.get(old.name);
    if (!now) {
      incompatible("actions", `action ${old.name} was removed`);
      continue;
    }
    const issue = flowIssue(payloadMember(old.name, old.payload), payloadMember(now.name, now.payload), "out");
    if (issue) incompatible("actions", `action ${old.name} payload ${issue}`);
  }

  for (const binding of prev.stateBindings) {
    if (!next.stateBindings.includes(binding)) incompatible("stateBindings", `state binding ${binding} was removed`);
  }

  const tokens = new Map(next.style.map((t) => [t.token, t]));
  for (const old of prev.style) {
    const now = tokens.get(old.token);
    if (!now) {
      incompatible("style", `style token ${old.token} was removed`);
    } else if (now.kind !== old.kind) {
      incompatible("style", `style token ${old.token} changed kind: ${old.kind} → ${now.kind}`);
    } else {
      const issue = flowIssue(tokenMember(old), tokenMember(now), "in");
      if (issue) incompatible("style", `style token ${old.token} ${issue}`);
    }
  }

  return issues;
}
