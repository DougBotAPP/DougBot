import type { ContentBlock } from "@dougbot/providers";
import type { StandingText } from "../cli-session/said";
import type { BrainTurn } from "./types";

/** A message as plain text for brains that take text: tool calls and results inline, provider blocks dropped. */
export const flattenContent = (content: string | ContentBlock[]): string =>
  typeof content === "string"
    ? content
    : content
        .map((b) =>
          b.type === "text"
            ? b.text
            : b.type === "tool_use"
              ? `[tool call ${b.name} ${JSON.stringify(b.input)}]`
              : b.type === "tool_result"
                ? `[tool result${b.isError ? " (error)" : ""}: ${b.content}]`
                : "",
        )
        .filter(Boolean)
        .join("\n");

/** The conversation's session id as `run_code`'s description writes it for a CLI session: filled in as the code runs. */
export const SESSION_PLACEHOLDER = "$DOUGBOT_SESSION";

/** `code` with the conversation's session in the placeholder's place, however the shell's name was written. */
export const withSession = (code: string, sessionId: string) =>
  code.replace(/\$(?:DOUGBOT_SESSION\b|\{DOUGBOT_SESSION\})/g, sessionId);

/**
 * A turn as a computer brain gets it: `thisTurn` is the "# This turn" block (ADR 0053 §10), what is true
 * for this turn only (the time, why it was called, where it is, memory and wiki found for the trigger,
 * a routine's time line); `thisTurnFound` is its end, what was found for the trigger (memory, wiki, recent actions).
 * Its system prompt holds only what doesn't change during its session.
 */
export type ComputerTurn = BrainTurn & {
  thisTurn?: string;
  thisTurnFound?: string;
  thisTurnRecall?: string;
  thisTurnReferences?: StandingText[];
  thisTurnStanding?: StandingText[];
};

/**
 * What a computer brain (Claude Code, Codex) reads this turn. Every turn starts
 * with "# This turn", so a live process or a resumed session never acts on the
 * time or the place it was started with. Then a new session gets the
 * conversation so far (the system text goes separately) and the trigger; a
 * resumed session already has everything up to its own last reply, so it gets
 * only what people said after it. `start`: where the turn starts ("You start in …", `prepareAgentCode`), read
 * with "# This turn" so the system text doesn't change with it: with the turn's facts, before what was found
 * (memory items are hints, and the line would read as one of them).
 */
export function computerPrompt(turn: ComputerTurn, start = ""): string {
  const all = turn.thisTurn?.trim() ?? "";
  const found = turn.thisTurnFound?.trim() ?? "";
  const head = found && all.endsWith(found) ? all.slice(0, -found.length).trim() : all;
  const now = [head, start.trim(), head === all ? "" : found].filter(Boolean).join("\n\n");
  const body = conversationPrompt(turn);
  return now ? `${now}\n\n${body}` : body;
}

function conversationPrompt(turn: BrainTurn): string {
  const messages = turn.messages;
  const resume = turn.session?.resume;
  const last = messages.at(-1);
  const { trigger, rest } = splitTrigger(last, turn.trigger.trim());
  if (!resume && turn.handoff) return `${turn.handoff}\n\nNow answer this:\n\n${trigger}`;
  // A resumed session already has everything up to its reply.
  const end = messages.length - 1;
  let from = resume ? messages.length : 0;
  while (from && messages[from - 1]?.role === "user") from--;
  const history: string[] = [];
  for (let i = from; i <= end; i++) {
    const m = messages[i];
    if (m && (i !== end || rest !== undefined))
      history.push(`${m.role === "user" ? "User" : "You"}: ${i === end ? rest : m.content}`);
  }
  if (!history.length) return trigger;
  const title = resume ? "New messages since your last reply" : "The conversation so far";
  return `${title}:\n\n${history.join("\n\n")}\n\nNow answer this:\n\n${trigger}`;
}

/**
 * The conversation without the trigger, which "Now answer this" gives once: the last user message is the trigger
 * itself, or holds it in its author's part (`[Ana]: …`, marked `(current message)` after others; a quote line,
 * attached files, a "sent through" line or notes may surround the text). That part and what follows it in the
 * message is then what "Now answer this" shows, its author kept.
 */
function splitTrigger(last: BrainTurn["messages"][number] | undefined, trigger: string) {
  const same = { rest: last?.content, trigger };
  if (last?.role !== "user" || !trigger) return same;
  const content = last.content.trimEnd();
  if (content.trim() === trigger) return { rest: undefined, trigger };
  const at = content.lastIndexOf(trigger);
  if (at === -1) return same;
  // The trigger's part starts at its author's label, after the parts before it (joined by a blank line).
  const head = content.slice(0, at);
  let from = -1;
  for (const m of head.matchAll(/(^|\n\n)(?:\(current message\) )?\[[^\]\n]*\]: /g)) {
    from = m.index + (m[1]?.length ?? 0);
  }
  if (from === -1) return same;
  const rest = content.slice(0, from).trimEnd();
  return {
    rest: rest || undefined,
    trigger: content.slice(from).replace(/^\(current message\) /, ""),
  };
}

/** The system text with the conversation's part after it (and `extra`), for a brain or runner that takes no `conversation`. */
export const systemWithConversation = (turn: Pick<BrainTurn, "system" | "conversation">, extra?: string) =>
  [turn.system, turn.conversation, extra].filter(Boolean).join("\n\n");
