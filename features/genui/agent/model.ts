// Where agents may use generative UI: what the app and the server share.
// No server code: the Availability view imports it.
export const AGENT_CHANGED_CHANNEL = "genui:agent-changed";
/** The plugin whose instructions agents also get while it is enabled. */
export const COEXISTING_PLUGIN = "genui";
export const COEXISTENCE_NOTICE =
  "The genui plugin is enabled. Agents in the projects enabled here get both plugins' instructions; run bb plugin disable genui to avoid it.";
export const APPLY_NOTE = "Changes apply when an agent's session next starts. Open sessions lose the tools at once when turned off.";
