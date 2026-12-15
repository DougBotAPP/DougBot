import { and, desc, type Executor, eq, schema } from "@dougbot/db";
import type { BrainTool } from "../brains/types";

/**
 * Delegation (docs/adr/doug-0068-agent-as-cli-session.md §8). A CLI session talks to another agent the way it talks to
 * people: `send_message` makes that agent's turn, and `await_event` says what it is waiting on. Neither is a second
 * mechanism: `send_message` is `ask_agent` (an answer comes back) or `tell_agent` (work handed over), a consultation
 * (ADR 0034) with the other agent's audience, holds, limits and budget; its result comes back once to the run that
 * sent it, an unanswered or failed turn included (`onConsultedRunFinished`). `await_event` reads the run's own
 * consultations; ending the turn is the wait, and the answer wakes the run (`wakesLater`).
 */

export const SEND_MESSAGE = "send_message";
export const AWAIT_EVENT = "await_event";

/** The two tools, listed when the run may ask other agents. */
export function delegationTools(all: readonly BrainTool[]): BrainTool[] {
  if (!all.some((t) => t.name === "ask_agent")) return [];
  return [
    {
      name: SEND_MESSAGE,
      description:
        "Send a message to another agent of the workspace: it gets a turn of its own with its tools and knowledge. `expect_reply` true (default): a question, its answer comes back to you here; false: work you hand over, its result comes back once done. It never makes you wait in this call. The other agent doesn't see this conversation: write so the message stands alone.",
      inputSchema: {
        type: "object",
        properties: {
          to: { type: "string", description: "The agent's handle, e.g. @infra." },
          text: { type: "string", minLength: 1, maxLength: 4000 },
          expect_reply: { type: "boolean" },
          new_thread: {
            type: "boolean",
            description:
              "Start a fresh independent parallel thread with this agent instead of continuing the default thread for this conversation.",
          },
          thread_id: {
            type: "string",
            description:
              "Continue a specific prior delegation thread returned as thread_id (mutually exclusive with new_thread).",
          },
        },
        required: ["to", "text"],
      },
      upFront: true,
    },
    {
      name: AWAIT_EVENT,
      description:
        "What you are waiting on from other agents: the messages you sent still open and those already answered. To wait, end your turn: you are woken here with each answer as it comes.",
      inputSchema: { type: "object", properties: {} },
      upFront: true,
    },
  ];
}

/** `send_message`'s input as `ask_agent`'s or `tell_agent`'s, or why it can't be. */
export function sendMessageCall(
  input: Record<string, unknown>,
): { ok: true; name: "ask_agent" | "tell_agent"; input: Record<string, unknown> } | { ok: false; error: string } {
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const text = typeof input.text === "string" ? input.text.trim() : "";
  if (!to || !text) return { ok: false, error: "Invalid input: send_message needs `to` and `text`." };
  const threadOpts: Record<string, unknown> = {
    ...(input.new_thread === true ? { new_thread: true } : {}),
    ...(typeof input.thread_id === "string" && input.thread_id.trim() ? { thread_id: input.thread_id.trim() } : {}),
  };
  return input.expect_reply === false
    ? { ok: true, name: "tell_agent", input: { agent: to, message: text, ...threadOpts } }
    : { ok: true, name: "ask_agent", input: { agent: to, question: text, ...threadOpts } };
}

/** The run's consultations: open ones it waits on, and answered ones, newest first. */
export async function awaitedEvents(db: Executor, run: { id: string; orgId: string }) {
  const { agentConsultations, agents } = schema;
  const rows = await db
    .select({
      id: agentConsultations.id,
      status: agentConsultations.status,
      kind: agentConsultations.kind,
      question: agentConsultations.question,
      handle: agents.handle,
    })
    .from(agentConsultations)
    .innerJoin(agents, eq(agents.id, agentConsultations.targetAgentId))
    .where(
      and(
        eq(agentConsultations.orgId, run.orgId),
        eq(agentConsultations.askerRunId, run.id),
        eq(agentConsultations.expectsReply, true),
      ),
    )
    .orderBy(desc(agentConsultations.createdAt))
    .limit(20);
  const line = (r: (typeof rows)[number]) => ({
    id: r.id,
    to: `@${r.handle}`,
    kind: r.kind,
    text: r.question.slice(0, 200),
  });
  const pending = rows.filter((r) => r.status === "open").map(line);
  const settled = rows.filter((r) => r.status !== "open").map((r) => ({ ...line(r), status: r.status }));
  return {
    pending,
    settled,
    next:
      pending.length > 0
        ? "End your turn to wait: each answer wakes you here."
        : "Nothing pending: go on with what you have.",
  };
}
