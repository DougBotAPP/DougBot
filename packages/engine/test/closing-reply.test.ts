import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { drainOutbox, grantScopes, listMessages, postPersonMessage, type ToolSource } from "../src";
import { closingReplyOf, FINAL_REPLY, FINAL_REPLY_UNSAID } from "../src/closing-reply";
import { type Fixture, setup } from "./fixtures";

/** A run's last message, sent with the call that ends its work (docs/adr/0043, addendum of 2026-12-23). */

setDefaultTimeout(30_000);

let f: Fixture | undefined;
afterEach(async () => {
  const current = f;
  f = undefined;
  await current?.close();
});

const DRIVE = ["drive:read", "drive:write"].map((scope) => ({ connectionId: null, scope }));
const SAID = "Fechei a conciliação: faltam R$ 1.200 para a Ana.";
const save = (over: Record<string, unknown> = {}) => ({
  id: "toolu_save",
  name: "create_artifact",
  input: { title: "Conciliação", kind: "document", markdown: "# Conciliação\n\nAna: R$ 1.200", ...over },
});

async function ask(reply: NonNullable<Parameters<typeof setup>[0]>["reply"], toolSources: ToolSource[] = []) {
  f = await setup({ artifactTools: true, toolSources, reply });
  const fx = f;
  await grantScopes(fx.db, fx.org.id, fx.agent.id, DRIVE);
  const asked = await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, fx.general.id, {
    body: "@dev concilia os prestadores",
  });
  await drainOutbox(fx.db, fx.handlers);
  const said = (await listMessages(fx.db, fx.owner.id, fx.org.id, fx.general.id)).filter((m) => m.id !== asked.id);
  const [run] = await fx.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, asked.id));
  return { fx, said, run };
}

describe("a step's final message", () => {
  const uses = [
    { id: "a", input: { path: "x" } },
    { id: "b", input: { [FINAL_REPLY]: "  Pronto.  " } },
  ];
  const ok = (id: string) => ({ toolUseId: id, result: { isError: false } });
  test("only when every call of the step worked", () => {
    expect(closingReplyOf(uses, [ok("a"), ok("b")])).toBe("Pronto.");
    expect(closingReplyOf(uses, [{ toolUseId: "a", result: { isError: true } }, ok("b")])).toBeNull();
    expect(closingReplyOf(uses, [ok("b")])).toBeNull();
    expect(closingReplyOf(uses, [{ toolUseId: "a" }, ok("b")])).toBeNull();
    expect(closingReplyOf([], [])).toBeNull();
    expect(closingReplyOf([{ id: "b", input: { [FINAL_REPLY]: "   " } }], [ok("b")])).toBeNull();
    expect(closingReplyOf([{ id: "b", input: null }], [ok("b")])).toBeNull();
  });
});

describe("in a run", () => {
  test("the message goes out with the file's card and no other call to the model", async () => {
    const { fx, said, run } = await ask(() => ({ chunks: [], toolUses: [save({ [FINAL_REPLY]: SAID })] }));
    expect(fx.provider.calls).toHaveLength(1);
    expect(said.map((m) => m.body)).toEqual([SAID]);
    expect(said[0]?.meta.artifacts).toMatchObject([{ title: "Conciliação", version: 1 }]);
    expect(run?.status).toBe("done");
    expect(run?.replyMessageId).toBe(said[0]?.id);
    expect(run?.transcript).not.toHaveProperty("closingReply");
  });

  test("a save that failed goes back to the model, and nothing it wrote ahead is posted", async () => {
    const { fx, said } = await ask((_request, call) =>
      call === 1
        ? { chunks: [], toolUses: [save({ kind: "table", [FINAL_REPLY]: SAID })] }
        : { chunks: ["Não consegui salvar o arquivo."] },
    );
    expect(fx.provider.calls).toHaveLength(2);
    expect(said.map((m) => m.body)).toEqual(["Não consegui salvar o arquivo."]);
  });

  test("a message that came in meanwhile is read first", async () => {
    let wrote = false;
    const slow: ToolSource = {
      name: "slow",
      tools: async () => [
        {
          name: "slow_check",
          description: "Checks.",
          scope: "",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          async execute(_input, ctx) {
            wrote = true;
            const fx = f as Fixture;
            await postPersonMessage({ db: fx.db, pubsub: fx.pubsub }, fx.owner.id, fx.org.id, ctx.channelId, {
              body: "@dev inclui o Bruno também",
            });
            return { content: "ok" };
          },
        },
      ],
    };
    const { fx, said } = await ask(
      (_request, call) =>
        call === 1
          ? {
              chunks: [],
              toolUses: [{ id: "toolu_slow", name: "slow_check", input: {} }, save({ [FINAL_REPLY]: SAID })],
            }
          : { chunks: ["Incluí o Bruno."] },
      [slow],
    );
    expect(wrote).toBe(true);
    const next = JSON.stringify(fx.provider.calls[1]?.request.messages);
    expect(next).toContain("inclui o Bruno");
    expect(next).toContain(FINAL_REPLY_UNSAID);
    // What it wrote before reading it is never posted.
    expect(said.map((m) => m.body)).toEqual(["@dev inclui o Bruno também", "Incluí o Bruno."]);
  });

  test("offered to a person's run on a model, never through a computer's bridge or to a routine", async () => {
    const { fx } = await ask(() => ({ chunks: ["ok"] }));
    const listed = (over: object) =>
      fx.tools
        ?.list({
          db: fx.db,
          orgId: fx.org.id,
          agentId: fx.agent.id,
          runId: crypto.randomUUID(),
          channelId: fx.general.id,
          threadRootId: crypto.randomUUID(),
          triggerMessageId: crypto.randomUUID(),
          ...over,
        })
        .then((tools) => Object.keys(tools.find((t) => t.name === "create_artifact")?.inputSchema.properties ?? {}));
    expect(await listed({})).toContain(FINAL_REPLY);
    for (const over of [{ bridge: { machineId: crypto.randomUUID() } }, { background: true }]) {
      const keys = await listed(over);
      expect(keys ?? []).toContain("markdown");
      expect(keys ?? []).not.toContain(FINAL_REPLY);
    }
  });
});
