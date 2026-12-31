import { afterEach, describe, expect, test } from "bun:test";
import type { schema } from "@dougbot/db";
import { AUTO_MODEL } from "@dougbot/providers";
import {
  addChannelMember,
  type Brain,
  brainModelForTier,
  createAgent,
  createJobHandlers,
  drainOutbox,
  postPersonMessage,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { computerAgent, macStatus } from "./machine-fixtures";

let f: Fixture;
afterEach(() => f?.close());

const MEDIUM = brainModelForTier("claude_code", "medium");

/** @infra hands work to @dev, on Claude Code; the models @dev's turns ran on, the person's own message last. */
async function hand(
  body: string,
  options: { on?: boolean; via?: "ask_agent" | "tell_agent"; agent?: Partial<typeof schema.agents.$inferInsert> } = {},
) {
  const via = options.via ?? "tell_agent";
  f = await setup({
    askAgent: true,
    handedWorkMedium: options.on ?? true,
    reply: (req) => {
      const last = JSON.stringify(req.messages.at(-1)?.content);
      return last.includes("start") && !last.includes("tool_result")
        ? {
            chunks: [],
            toolUses: [{ name: via, input: { agent: "@dev", [via === "ask_agent" ? "question" : "message"]: body } }],
          }
        : { chunks: ["ok"] };
    },
  });
  await computerAgent(f, {
    brainModel: AUTO_MODEL,
    brainEffort: AUTO_MODEL,
    cliSession: true,
    brainFallback: false,
    ...options.agent,
  });
  const infra = await createAgent(
    f.db,
    f.owner.id,
    f.org.id,
    { name: "Infra", handle: "infra", role: "Infra", instructions: "", credentialId: f.credential.id },
    { model: "claude-sonnet-5-5" },
  );
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: infra.id });
  const seen: { model?: string; effort?: string }[] = [];
  const brain: Brain = {
    kind: "claude_code",
    async *run(turn) {
      seen.push({ model: turn.model, effort: turn.effort });
      yield { type: "done", text: "Status: done\nResult: ready." };
    },
  };
  const handlers = createJobHandlers({
    ...f.jobDeps,
    brains: { claude_code: () => brain },
    machines: { status: async (id) => macStatus(id) },
  });
  const say = async (text: string) => {
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: text });
    await drainOutbox(f.db, handlers);
  };
  await say("@infra start");
  await say("@dev write the monthly report from the sheet");
  return seen;
}

describe("work another agent hands over (doug-0259)", () => {
  test.each(["tell_agent", "ask_agent"] as const)(
    "%s: the medium tier does it, a person's own request keeps the large one",
    async (via) => {
      const seen = await hand("Write the captions for the 8 posts in the sheet", { via });
      expect(seen.map((s) => s.model)).toEqual([MEDIUM, "opus"]);
      expect(seen.map((s) => s.effort)).toEqual(["medium", "medium"]);
    },
  );

  test("several steps think harder, on the same tier", async () => {
    const seen = await hand("Do this:\n1. read the sheet\n2. write the captions\n3. upload them");
    expect(seen[0]).toEqual({ model: MEDIUM, effort: "high" });
  });

  test("what costs when it goes wrong keeps the large one", async () => {
    const seen = await hand("Run the migration on the shop's database and check it");
    expect(seen.map((s) => s.model)).toEqual(["opus", "opus"]);
  });

  test("a model a person picked is kept", async () => {
    const seen = await hand("Write the captions", { agent: { brainModel: "opus" } });
    expect(seen.map((s) => s.model)).toEqual(["opus", "opus"]);
  });

  test("off, nothing changes", async () => {
    const seen = await hand("Write the captions", { on: false });
    expect(seen.map((s) => s.model)).toEqual(["opus", "opus"]);
  });
});
