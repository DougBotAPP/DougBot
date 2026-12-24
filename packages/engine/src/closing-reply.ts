import type { JsonSchema } from "./tools/json-schema";

/**
 * A run's last message sent with the call that ends its work (docs/adr/0043-tools-and-context-on-demand.md, addendum
 * of 2026-12-23). An agent that saves its deliverable used to pay one more model call, its whole prompt read again,
 * only to say so. With `final_reply` the message comes with the file: once every call of that step worked, the run
 * takes it as the model's answer and ends as any answer does, held to the same checks before it is posted.
 *
 * Never on a computer's CLI (its own loop writes the answer) nor on a routine's run (it speaks through `hand_off`).
 */
export const FINAL_REPLY = "final_reply";

export const FINAL_REPLY_LINE =
  "Is it your last step? Send your final message in the same call, in `final_reply`: a turn only to say it's saved is waste.";

export const FINAL_REPLY_INPUT = {
  type: "string",
  maxLength: 8_000,
  description:
    "Your whole final message to the person, results first: posted with the file's card, it ends the run. Leave it out only when work remains after this save.",
} as const satisfies JsonSchema;

/** Told to the model when a message arrived first: what it wrote is still unsaid. */
export const FINAL_REPLY_UNSAID =
  "(Your final_reply wasn't posted: this came in first. Take it into account, then write your answer.)";

/** The step's final message, when one of its calls carries it and all of them worked. */
export function closingReplyOf(
  uses: readonly { id: string; input: unknown }[],
  results: readonly { toolUseId: string; result?: { isError?: boolean } }[],
): string | null {
  const worked = new Set(results.filter((r) => r.result && !r.result.isError).map((r) => r.toolUseId));
  if (uses.length === 0 || uses.some((u) => !worked.has(u.id))) return null;
  for (const use of [...uses].reverse()) {
    const said = (use.input as Record<string, unknown> | null)?.[FINAL_REPLY];
    if (typeof said === "string" && said.trim()) return said.trim();
  }
  return null;
}
