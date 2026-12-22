import { afterEach, expect, test } from "bun:test";
import { and, countQueries, eq, schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import {
  buildRunContext,
  createWebToolSource,
  directPageLookup,
  MEETING_JOIN_TOOL,
  openPersonAgentDm,
  postPersonMessage,
  RIGHT_HAND,
  rightHandPrompt,
  type ToolContext,
} from "../src";
import { chatFormatBlock, MENTION_RULE } from "../src/context";
import { fixedPageFormat, pageMeasurement } from "../src/page-parts";
import { isStableTool } from "../src/tools/directory";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

test("47ebd89079 b3d5c4e7c4: a fixed output for a quoted public measurement takes precedence over default charts", () => {
  const page = "https://www.rfc-editor.org/rfc/rfc6455.txt";
  for (const phrase of [
    "exatamente no formato",
    "neste formato exato",
    "use this exact format",
    "exactly in the following format",
  ]) {
    for (const unit of ["bytes", "seconds", "octetos", "caracteres", "milissegundos"]) {
      const body = `Read ${page}. What is the limit in ${unit}? Cite a passage. ${phrase} N=123.`;
      expect(pageMeasurement(body)?.(page)).toBeDefined();
      for (const question of [body, body.toUpperCase(), body.replaceAll(" ", "\n ")]) {
        expect(fixedPageFormat(question)).toBe(true);
        for (const extra of [
          " Include a chart.",
          " Um gráfico também.",
          " Compare com nossa equipe.",
          " Use the workspace budget.",
        ]) {
          expect(fixedPageFormat(question + extra)).toBe(false);
        }
      }
      expect(fixedPageFormat(body.replace(phrase, ""))).toBe(false);
    }
  }
  expect(fixedPageFormat("Read https://example.org/exact-format. Quote the limit in bytes.")).toBe(false);
  for (const negated of [
    "Não use o formato exato",
    "Do not use this exact format",
    "Don't use an exact format",
    "não escreva exatamente no formato",
  ])
    expect(fixedPageFormat(negated)).toBe(false);
  expect(chatFormatBlock()).toContain("chart JSON");
  expect(chatFormatBlock(true)).not.toContain("chart JSON");
  expect(chatFormatBlock(true)).toContain(MENTION_RULE);
  expect(chatFormatBlock(true)).toContain("Check units");
});

test("9589889dca: a fixed public answer omits private setup data, retains authority and leaves the next full snapshot intact", async () => {
  f = await setup({ rightHand: true });
  const [agent] = await f.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!agent) throw Error("missing right hand");
  const member = await addMember(f.db, f.org.id, "member");
  for (const personId of [f.owner.id, member.id])
    for (const inDm of [false, true]) {
      const prompt = (fixedPageAnswer = false) =>
        countQueries(() => rightHandPrompt({ db: f.db }, { orgId: f.org.id, agent, personId, inDm, fixedPageAnswer }));
      const original = await prompt();
      const focused = await prompt(true);
      const again = await prompt();
      expect(again.result).toBe(original.result);
      expect(original.result).toContain("# The team now");
      expect(focused.result).not.toContain("# The team now");
      expect(focused.result).not.toContain("# Not set up yet");
      expect(focused.result).not.toContain("# Starting the team");
      expect(focused.result).not.toContain("budget US$");
      expect(focused.queries).toBeLessThan(again.queries);
      const preserved =
        original.result.slice(0, original.result.indexOf("# The team now")) +
        original.result.slice(original.result.indexOf("# Your cards"));
      expect(focused.result).toBe(preserved);
      expect(focused.result.includes("They can't:")).toBe(personId === member.id);
      expect(focused.result).toContain("Never ask for a key");
    }
});

test("778170d8d1 adb215c049: joining stays out of the public reader and a pasted meeting never selects it", async () => {
  const web = await createWebToolSource().tools({} as ToolContext);
  const page = "https://www.rfc-editor.org/rfc/rfc6455.txt";
  for (const invite of [
    "https://meet.google.com/abc-defg-hij",
    "https://teams.live.com/meet/1234567890",
    "https://teams.microsoft.com/meet/1234567890",
  ])
    for (const read of ["Read", "Leia", "Check", "Use web_fetch"])
      for (const suffix of ["", ".", ")"]) {
        const ask = (url: string) =>
          directPageLookup(`${read} <${url}>${suffix} What is the limit in bytes? Quote it.`, web);
        expect(ask(page)).toBe(true);
        expect(ask(invite)).toBe(false);
        expect(ask(`${page} and ${invite}`)).toBe(false);
      }
  expect(isStableTool({ name: MEETING_JOIN_TOOL, scope: "" })).toBe(false);
});

test("f4cd5cd483: the public answer keeps approval, safety and follow-through rules for both roles after selection", async () => {
  f = await setup({ rightHand: true });
  const [right] = await f.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!right) throw Error("missing right hand");
  for (const agent of [right, f.agent]) {
    const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, agent.id);
    const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
      body: "Read https://www.rfc-editor.org/rfc/rfc6455.txt What is the limit in bytes? Quote it. Use this exact format N=123.",
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw Error("no run");
    const build = async (fixed: boolean) => {
      let selected = false;
      return systemText(
        (
          await buildRunContext(f.db, run, agent, {
            maxMessages: 10,
            toolsAvailable: true,
            capabilities: async () => {
              await Promise.resolve();
              selected = true;
              return "web_fetch";
            },
            get fixedPageAnswer() {
              expect(selected).toBe(true);
              return fixed;
            },
          })
        ).system,
      );
    };
    const full = await build(false);
    const focused = await build(true);
    expect(full).toContain("::card[p1]");
    expect(focused).not.toContain("::card[p1]");
    expect(full).toContain("chart JSON");
    expect(focused).not.toContain("chart JSON");
    expect(focused.slice(0, focused.indexOf("# Chat format"))).toBe(full.slice(0, full.indexOf("# Chat format")));
    for (const guard of ["# Security & data", "# Approvals", MENTION_RULE, "# Follow through", "web_fetch"])
      expect(focused).toContain(guard);
  }
});
