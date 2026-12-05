import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, isNull, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  createSkillToolSource,
  createToolGateway,
  drainOutbox,
  insertMessage,
  openDm,
  postPersonMessage,
  type ToolContext,
  useDougTeam,
} from "../src";
import { leanSystem } from "../src/cli-session/lean";
import { houseAwayText } from "../src/doug-team/protected";
import { setDougTeamTexts } from "../src/doug-team/texts";
import { TEST_DOUG_TEAM_TEXTS } from "./doug-team-texts";
import { type Fixture, setup } from "./fixtures";

/*
 * A server that made the Doug team and doesn't have the house's texts now
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): the agent is told what it is without. Untold, one
 * whose editing skill was away opened another and said it was that one.
 */

const HEADING = "# The house's material is unavailable right now";
const SKILL = "direcao-de-video";

let f: Fixture;
afterEach(async () => {
  setDougTeamTexts(TEST_DOUG_TEAM_TEXTS);
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

async function team() {
  f = await setup({ rightHand: true });
  await useDougTeam({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, { handles: ["sony"], locale: "pt-BR" });
  const [sony] = await f.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.handle, "sony"), isNull(schema.agents.archivedAt)));
  if (!sony) throw new Error("no sony");
  const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: sony.id }, { pubsub: f.pubsub });
  /** Asks the SONY for an edit in its DM and gives the system text its model read. */
  const ask = async (body: string) => {
    const before = f.provider.calls.length;
    await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, { body });
    await drainOutbox(f.db, f.handlers);
    const mine = f.provider.calls
      .slice(before)
      .map((c) => systemText(c.request.system))
      .find((s) => s.includes("(@sony)"));
    if (!mine) throw new Error("the SONY was not asked");
    return mine;
  };
  return { sony, dm, ask };
}

describe("an agent without the house's texts", () => {
  test("is told its instructions and house skills are unavailable, by name, and not to put another in their place", async () => {
    const { ask } = await team();
    expect(await ask("edita o vídeo")).not.toContain(HEADING);
    setDougTeamTexts(null);
    const away = await ask("edita o vídeo de novo");
    const block = away.slice(away.indexOf(HEADING));
    expect(away).toContain(HEADING);
    expect(block).toContain("your standing instructions from the house");
    expect(block).toContain(`\`${SKILL}\``);
    expect(block).toContain("never say or suggest that another skill is that one");
    // Back with the texts, nothing of it is left.
    setDougTeamTexts(TEST_DOUG_TEAM_TEXTS);
    expect(await ask("e agora")).not.toContain(HEADING);
  });

  test("loading one of its house skills says it is unavailable, never that it has no such skill", async () => {
    const { sony, dm } = await team();
    setDougTeamTexts(null);
    const gateway = createToolGateway({
      sources: [createSkillToolSource({ db: f.db, blobs: f.artifactDeps.blobs, pubsub: f.pubsub })],
    });
    const trigger = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "edita o vídeo",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: sony.id,
        channelId: dm.id,
        threadRootId: trigger.id,
        triggerMessageId: trigger.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: sony.id,
      runId: run.id,
      channelId: dm.id,
      threadRootId: trigger.id,
      triggerMessageId: trigger.id,
    };
    const res = await gateway.invoke(ctx, { toolUseId: "tu_away", name: "load_skill", input: { name: SKILL } });
    if (res.type !== "result") throw new Error(`not a result: ${res.type}`);
    expect(res.output.content).toContain("is a house skill whose text is unavailable on this server right now");
  });

  test("a CLI session keeps the notice however long the rest is", () => {
    const system = `# Your instructions\nEdite.\n\n${houseAwayText({ instructions: true, skills: [SKILL] })}\n\n# Chat format\n${"x".repeat(500)}`;
    expect(leanSystem(system, 900).text).toContain(HEADING);
  });
});
