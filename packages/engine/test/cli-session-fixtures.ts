import type { schema } from "@dougbot/db";
import { type Brain, type BrainEvent, type BrainTurn, postPersonMessage } from "../src";
import type { Fixture } from "./fixtures";
import { computerAgent } from "./machine-fixtures";

/** Helpers for the agent as a CLI session (docs/adr/doug-0068-agent-as-cli-session.md): a computer and a scripted CLI. */

export { macStatus as statusOf } from "./machine-fixtures";

export function cliAgent(fx: Fixture, over: Partial<typeof schema.agents.$inferInsert> = {}) {
  return computerAgent(fx, { cliSession: true, ...over });
}

/** A Claude Code stand-in that replays a script per turn and keeps what each turn received (its text resolved). */
export function scriptedCli(script: (n: number, turn: BrainTurn) => AsyncIterable<BrainEvent> | BrainEvent[]) {
  const seen: (BrainTurn & { thisTurn?: string })[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      const n = seen.length;
      const t = turn as BrainTurn & { thisTurn?: string };
      seen.push({ ...t, system: t.system, messages: [], ...(t.thisTurn ? { thisTurn: t.thisTurn } : {}) });
      yield* script(n, turn) as AsyncIterable<BrainEvent>;
    },
  };
  return { brain, seen };
}

export const post = (fx: Fixture, body: string, threadId?: string) =>
  postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body,
    ...(threadId ? { threadId } : {}),
  });
