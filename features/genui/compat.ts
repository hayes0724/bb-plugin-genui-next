// Whether a new revision of a contract keeps every reply written against the
// old one valid. Shared by the server and the app bundle.
//
// Compatible: the same alias; the old props in the same order, each with the
// same shape (written the same way in a reply) and the same or wider bounds;
// new props only at the end and optional; every old action, state binding and
// style token still present, payloads under the same rule. Anything else needs a new major (a new
// contract ID) and a new alias. Implementation, purpose, tags, examples and
// dependencies may change freely; the catalog checks dependencies separately.
import type { CatalogIssue } from "./issues";
import type { Descriptor } from "./schema";
import { fieldsAssignable, fieldsSameShape, isAssignable, sameShape } from "./signature";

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
    if (old.optional && !now.optional) return incompatible(path, `prop ${old.name} became required`);
    if (!sameShape(old.type, now.type)) return incompatible(path, `prop ${old.name} changed shape`);
    if (!isAssignable(old.type, now.type)) return incompatible(path, `prop ${old.name} narrowed its type`);
  });
  next.props.slice(prev.props.length).forEach((added, j) => {
    if (!added.optional) incompatible(`props[${prev.props.length + j}]`, `new prop ${added.name} must be optional`);
  });

  const actions = new Map(next.actions.map((a) => [a.name, a]));
  for (const old of prev.actions) {
    const now = actions.get(old.name);
    if (!now) incompatible("actions", `action ${old.name} was removed`);
    else if (!fieldsSameShape(old.payload, now.payload)) incompatible("actions", `action ${old.name} payload changed shape`);
    else if (!fieldsAssignable(old.payload, now.payload)) incompatible("actions", `action ${old.name} narrowed its payload`);
  }

  for (const binding of prev.stateBindings) {
    if (!next.stateBindings.includes(binding)) incompatible("stateBindings", `state binding ${binding} was removed`);
  }

  const tokens = new Map(next.style.map((t) => [t.token, t]));
  for (const old of prev.style) {
    const now = tokens.get(old.token);
    const sameValues = !old.values || (now?.values !== undefined && old.values.every((v) => now.values!.includes(v)));
    if (!now || now.kind !== old.kind || !sameValues) incompatible("style", `style token ${old.token} was removed or changed`);
  }

  return issues;
}
