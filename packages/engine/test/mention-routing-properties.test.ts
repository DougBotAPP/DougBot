import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { EVERYONE_WORDS, mentionsEveryone } from "@dougbot/i18n/everyone";
import { firstMentioned, mentionsHandle } from "@dougbot/ui/markdown";
import { referenceProse } from "@dougbot/ui/quote";
import {
  addChannelMember,
  createAgent,
  drainOutbox,
  insertMessage,
  listMembers,
  mentionsByName,
  parseChannelNames,
  parseMentionHandles,
  postPersonMessage,
  runRoutineNow,
  unreachedPeople,
} from "../src";
import { proposalSummary } from "../src/context/tools";
import { reachOf } from "../src/reach";
import { extractSkillMentions } from "../src/skill-mentions";
import { addMember, setupEach } from "./fixtures";
import { channelRoutine, messagesIn, routineDeps } from "./routine-fixtures";

const setup = setupEach(afterEach);
const tick = String.fromCharCode(96);
const fence = tick.repeat(3);
const ignored = (body: string) => [
  `> ${body}`,
  tick + body + tick,
  `${fence}ts\n${body}\n${fence}`,
  `[${body}](https://example.org)`,
];
const member = (name: string, handle: string) => ({ name, handle, person: true });

test("61490809b9 7bf6341169: only the longest unambiguous member name in prose is rewritten", () => {
  for (const name of ["Ana Souza", "Ágata Sá", "Lia (QA)", "José A+B", "Núbia Reis"]) {
    const first = name.split(" ")[0] ?? "";
    const team = [member(first, "first"), member(name, "full")];
    for (const written of [name, name.toUpperCase(), name.normalize("NFD")]) {
      const tag = `@${written}`;
      for (const protectedText of ignored(tag)) {
        const text = `${protectedText}\n${tag}!`;
        expect(mentionsByName(text, team)).toBe(`${protectedText}\n@full!`);
      }
      expect(mentionsByName(tag, team, [name])).toBe("@full");
      expect(mentionsByName(tag, team.slice(0, 1), [name])).toBe(written);
      for (const person of [true, false]) {
        const both = [...team, { name, handle: "twin", person }];
        expect(mentionsByName(tag, both)).toBe(written);
        expect(mentionsByName(tag, both.reverse())).toBe(written);
      }
    }
  }
});

test("names, handles and skill calls in a literal do not trigger work, even before a closing fence", () => {
  const agents = [{ handle: "dev" }, { handle: "other" }];
  for (const piece of [
    ...ignored("@dev /skill:deploy $check"),
    `${fence}\n@dev /skill:deploy $check`,
    "https://example.org/@dev",
  ]) {
    const body = `@other agora\n${piece}`;
    expect(parseMentionHandles(body)).toEqual(["other"]);
    expect(mentionsHandle(body, "dev")).toBe(false);
    expect(firstMentioned(body, agents)).toBe(agents[1]);
    expect(firstMentioned(piece, agents)).toBeUndefined();
    expect(extractSkillMentions(body)).toEqual([]);
  }
  for (const mark of [fence, "~~~"]) expect(extractSkillMentions(`$do\n${mark}\n$skip`)).toEqual(["do"]);
});

test("f51cbfdd89: references survive punctuation and case changes but never link examples or numeric issues", () => {
  for (let n = 0; n < 64; n++) {
    const ref = `#Plan-${n}`;
    for (const body of [
      `${fence}md\n#hidden`,
      `${tick}#hidden${tick}`,
      "[#hidden](https://example.org)",
      "https://example.org/#hidden",
    ]) {
      expect(parseChannelNames([ref, ref.toLowerCase(), `#${n}`, body].join("\n"))).toEqual([`plan-${n}`]);
    }
  }
});

test("ordinary prose cannot notify part of a word, an address or a package scope", () => {
  for (const id of ["dev", "ana_2", "qa-3"]) {
    for (const text of [`á@${id}`, `@${id}é`, `@${id}\u0301`, `@${id}/kit`, `site.example/@${id}`, `@${id}.example`]) {
      expect(parseMentionHandles(text)).toEqual([]);
      expect(mentionsHandle(text, id)).toBe(false);
    }
    expect(parseMentionHandles(`(${id} @${id.toUpperCase()}), @${id}.`)).toEqual([id]);
  }
});

test("only typed mentions outside examples create runs or broadcast in any supported language", async () => {
  const f = await setup();
  const post = (body: string) =>
    postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
  for (const word of EVERYONE_WORDS) {
    const code = `${tick}@${word} @dev${tick}`;
    const m = await post(`exemplo ${code}`);
    expect(m.body).toBe(`exemplo ${code}`);
    expect(m.meta.mentionsEveryone).toBeUndefined();
    expect(m.mentionedAgentIds).toEqual([]);
    expect(await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id))).toHaveLength(
      0,
    );
  }
  const real = await post(`${fence}\n@todos\n${fence}\n@dev test`);
  expect(real.mentionedAgentIds).toEqual([f.agent.id]);
  expect(real.meta.mentionsEveryone).toBeUndefined();
});

test("an outsider named only in a quoted passage or code is absent from missed deliveries", async () => {
  const f = await setup();
  await addMember(f.db, f.org.id, "member", "Beatriz Souza");
  await listMembers(f.db, f.org.id);
  const list = (body: string) => unreachedPeople(f.db, { orgId: f.org.id, channelId: f.general.id, body });
  expect(await list("@Beatriz Souza")).toEqual(["beatriz"]);
  for (const body of ignored("@Beatriz Souza")) {
    expect(await list(body)).toEqual([]);
  }
});

test("cbd4cc8d16: when judging fails only agents addressed at the start receive the message", async () => {
  const f = await setup({
    judge: (kind) => {
      if (kind === "mention_needs_nothing") throw new Error("offline");
    },
  });
  const targets: { handle: string; id: string }[] = [];
  for (const handle of ["ada", "bia", "caio"]) {
    const agent = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: handle, handle, credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: agent.id });
    targets.push(agent);
  }
  const start = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev revisão",
  });
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, start.id));
  if (!run) throw new Error("missing run");
  const cases = new Map<string, string[]>();
  for (let mask = 0; mask < 8; mask++) {
    const lead = targets.filter((_, i) => mask & (1 << i));
    const tail = targets.filter((a) => !lead.includes(a));
    const names = (list: typeof targets) => list.map((a) => `@${a.handle.toUpperCase()}`).join(", ");
    const m = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: `${names(lead)} revisem o texto de ${names(tail)}`,
    });
    cases.set(
      m.id,
      lead.map((a) => a.id),
    );
  }
  await drainOutbox(f.db, f.handlers);
  const decisions = await f.db.select().from(schema.routingDecisions);
  for (const [id, ids] of cases) {
    const d = decisions.find((x) => x.messageId === id);
    expect(d?.error).toBe("offline");
    expect(new Set(d?.selectedAgentIds)).toEqual(new Set(ids));
  }
}, 30000);

test("1adc7dc114: listing responsibilities and apps never turns an agent label into a call", () => {
  for (const handle of ["dev", "qa-2", "agent_42"]) {
    for (const agent of [handle, `@${handle}`, ` @${handle.toUpperCase()} `, `\t@${handle}`]) {
      for (const on of [false, true]) {
        const text = proposalSummary("update", [{ agent, role: "reviewer" }], [{ agent, line: { label: "Docs", on } }]);
        expect(parseMentionHandles(text)).toEqual([]);
        expect(text).toBe(`update, ${handle} → reviewer, ${handle} ${on ? "+" : "−"}Docs`);
      }
    }
  }
});

test("in every locale an address, package or domain cannot broadcast", () => {
  for (const word of EVERYONE_WORDS) {
    expect(mentionsEveryone(`(@${word}!)`)).toBe(true);
    for (const text of [`á@${word}`, `@${word}\u0301`, `/@${word}`, `@${word}/lib`, `@${word}.org`]) {
      expect(mentionsEveryone(text)).toBe(false);
      expect(mentionsHandle(text, word)).toBe(false);
    }
  }
});

test("protected spans retain offsets even when an example contains a fence opener or a quoted command", () => {
  for (const newline of ["\n", "\r\n"]) {
    for (const text of ["🎨", "あ", "á".normalize("NFD"), "x".repeat(512)]) {
      const code = [`${fence}md`, text, " > @dev", `${fence}ts`, "@dev", fence].join(newline);
      const body = `${code + newline}@real`;
      expect(referenceProse(body).indexOf("@real")).toBe(body.indexOf("@real"));
      expect(parseMentionHandles(body)).toEqual(["real"]);
      expect(mentionsByName(body, [member("dev", "fake"), member("real", "yes")])).toBe(`${code + newline}@yes`);
    }
  }
});

for (const lostCreator of [false, true]) {
  test(`13995fc5b5: each distinct routine addressee is ${lostCreator ? "reported unreachable" : "called once"}, across positions and case`, async () => {
    let message = "";
    const f = await setup({
      handOff: true,
      judge: (kind) => (kind === "mention_needs_nothing" ? 1 : undefined),
      reply: (req) => {
        if (!req.tools?.some((t) => t.name === "hand_off") || JSON.stringify(req.messages).includes("Posted."))
          return { chunks: ["Feito."] };
        return { chunks: [], toolUses: [{ name: "hand_off", input: { message } }] };
      },
    });
    const ids = new Map<string, string>();
    for (const handle of ["ops", "qa", "docs"]) {
      const a = await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        { name: handle, handle, credentialId: f.credential.id },
        { model: "claude-sonnet-5-5" },
      );
      await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { agentId: a.id });
      ids.set(handle, a.id);
    }
    const posted = f.handlers["message.posted"];
    if (!posted) throw new Error("no message.posted handler");
    const handlers = lostCreator
      ? {
          ...f.handlers,
          "message.posted": async (...args: Parameters<typeof posted>) => {
            for (const m of await f.db.select().from(schema.messages)) {
              const brief = m.meta.routineBrief as Record<string, unknown> | undefined;
              if (brief?.creatorUserId)
                await f.db
                  .update(schema.messages)
                  .set({ meta: { ...m.meta, routineBrief: { ...brief, creatorUserId: null } } })
                  .where(eq(schema.messages.id, m.id));
            }
            return posted(...args);
          },
        }
      : f.handlers;
    for (const [i, targets] of [["ops"], ["qa", "ops"], ["docs", "ops", "qa"]].entries()) {
      message = `Chamado ${i} para ${targets.map((t) => `@${t}`).join(", ")} e @OPS.`;
      const routine = await channelRoutine(f, { name: `Revisão ${i}`, access: "act" });
      await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
      await drainOutbox(f.db, handlers);
      const m = (await messagesIn(f, f.general.id)).find((x) => x.body === message);
      if (!m) throw new Error("routine post missing");
      const runs = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, m.id));
      expect(runs.map((r) => r.agentId).sort()).toEqual(lostCreator ? [] : targets.map((t) => ids.get(t) ?? "").sort());
      expect(
        reachOf(m.meta)
          .map((e) => [e.handle, e.reason])
          .sort(),
      ).toEqual(lostCreator ? targets.map((t) => [t, "routine_creator_reach"]).sort() : []);
    }
  }, 30000);
}
