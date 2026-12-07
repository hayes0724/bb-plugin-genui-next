// The Button's contract, `interactive/button@1`: a label, and the answer a
// pick stages (the label when omitted). Its one action, `answer`, carries
// that text; it is the only event the view raises. It reads no state and
// binds none.
import type { DescriptorInput } from "../schema";

export const BUTTON_CONTRACT = "interactive/button@1";

export const INTERACTIVE_BUTTON: DescriptorInput = Object.freeze({
  id: BUTTON_CONTRACT,
  alias: "InteractiveButtonV1",
  purpose: "A button that adds an answer to the person's message box for them to send. It never sends. Buttons in one block answer one question: a pick replaces the block's earlier pick.",
  props: [
    { name: "label", type: { type: "string", maxLength: 80 }, optional: false },
    { name: "answer", type: { type: "string", maxLength: 500 }, optional: true },
  ],
  actions: [{ name: "answer", payload: [{ name: "text", type: { type: "string", maxLength: 500 }, optional: false }] }],
  implementation: { kind: "native", implementationId: "interactive.button", rendererKey: "interactive.button", version: "1.0.0" },
  examples: [
    { title: "An answer", props: { label: "Deploy", answer: "Yes, deploy it" } },
    { title: "The label as the answer", props: { label: "Leave it" } },
  ],
}) as DescriptorInput;
