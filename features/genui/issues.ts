// Stable diagnostics for pack validation and catalog changes.
// Shared by the server and the app bundle: no Node or SDK runtime imports.

export type CatalogIssueCode =
  /** The input does not match the pack format or breaks a published limit. */
  | "invalid-pack"
  /** A contract ID is declared twice, in one pack or across installed packs. */
  | "duplicate-id"
  /** An alias is claimed twice, in one pack or across installed packs. */
  | "duplicate-alias"
  /** An alias once bound to one contract is claimed by another. */
  | "alias-rebound"
  /** A known contract arrives with a different alias. */
  | "alias-changed"
  /** A known contract changed in a way old replies cannot survive. */
  | "incompatible-change"
  /** Contracts depend on each other in a loop. */
  | "cycle"
  /** A dependency, slot target or bound contract is not installed. */
  | "missing-dependency"
  /** A native renderer key is not compiled into this engine. */
  | "unknown-native-key"
  /** An implementation ID is used twice for one contract. */
  | "duplicate-implementation"
  /** An example does not validate against its contract. */
  | "invalid-example"
  /** A recipe template does not type-check against the contracts it uses. */
  | "invalid-recipe"
  /** The pack needs a newer engine. */
  | "engine-too-old"
  /** An update lowers the pack revision or changes content without raising it. */
  | "invalid-revision"
  /** A change removes a pack that is not installed. */
  | "unknown-pack"
  /** A change removes or replaces a pack the engine ships. */
  | "builtin-pack"
  /** A pack claims an alias a built-in pack ships. */
  | "reserved-alias"
  /** The change was prepared against an older catalog revision. */
  | "stale-revision"
  /** A change names a pack revision that is not the installed one. */
  | "stale-pack"
  /** A pack or descriptor brought in by a change is over its byte limit. */
  | "too-large"
  /** A custom recipe changed without raising its definition revision (its version minor). */
  | "definition-revision"
  /** An imported file is not JSON. */
  | "invalid-json"
  /** A provider tried to install the local Custom pack. */
  | "local-pack"
  /** The named plugin has no packs.get. */
  | "no-provider-method"
  /** A provider's packs.get answer is not a supported envelope. */
  | "invalid-provider-answer"
  /** The provider or the host refused the packs.get call. */
  | "provider-refused"
  /** The provider is not loaded, failed or did not answer. */
  | "provider-unreachable"
  /** The provider serves no packs now. */
  | "provider-none"
  /** The provider answered unavailable, with its own reason. */
  | "provider-unavailable"
  /** Saved catalog state does not have the expected shape. */
  | "invalid-state";

export interface CatalogIssue {
  code: CatalogIssueCode;
  message: string;
  packId?: string;
  contractId?: string;
  /** Where in the pack, e.g. `components[2].props[0].type`. */
  path?: string;
}
