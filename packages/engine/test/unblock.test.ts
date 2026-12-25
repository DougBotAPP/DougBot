import { afterEach, describe, expect, test } from "bun:test";
import { asc, schema } from "@dougbot/db";
import type { ModelRequest } from "@dougbot/providers";
import { createAgent, drainOutbox, postPersonMessage } from "../src";
import { noticeText } from "../src/notices";
import { type Teammate, unblockNudge, unblockStep, untoldLifters, whoLifts } from "../src/unblock";
import { type Fixture, setup } from "./fixtures";

/**
 * A colleague's block another agent can lift (docs/adr/doug-0235-loose-ends-read-in-code.md): that agent hears it from the
 * one who asked, and the person hears who has it, never "o Operador precisa publicar" to pass on by hand.
 */

const TEAM: Teammate[] = [
  { id: "ops", handle: "operador", name: "Operador" },
  { id: "rosa", handle: "rosa", name: "Rosa" },
  { id: "copy", handle: "copy", name: "Copy" },
  { id: "copy-video", handle: "copy-video", name: "Copy de vídeo" },
  { id: "ed", handle: "editor", name: "Édison" },
];
const blocked = (step: string, status = "blocked") =>
  `Status: ${status}\nResult: falta uma parte.\nEvidence: none\nUnblock: ${step}`;
const lifts = (step: string, status?: string) => whoLifts(blocked(step, status), TEAM)?.id ?? null;

describe("who can lift a block", () => {
  test.each([
    ["O Operador publica o arquivo no site e confirma que abriu.", "ops"],
    ["Operador publicar a página nova.", "ops"],
    ["o agente Operador precisa liberar a porta.", "ops"],
    ["@operador abre o acesso à pasta.", "ops"],
    ["O Operador ou a Ana libera a pasta.", "ops"],
    ["A Rosa manda a versão final da imagem. Depois eu fecho.", "rosa"],
    ["Peça à Rosa o arquivo aberto.", "rosa"],
    ["Pedir para a Rosa reenviar a planilha.", "rosa"],
    ["OK da Rosa sobre a cor do fundo.", "rosa"],
    ["Aprovação final do Operador.", "ops"],
    ["Copy de vídeo escreve a chamada de 5 segundos.", "copy-video"],
    ["O Édison corta a cena 3.", "ed"],
    ["Ask @operador to open port 443.", "ops"],
    ["The Operador needs to publish the page.", "ops"],
    ["Approval from @rosa on the new logo.", "rosa"],
    ["**@operador** sobe o arquivo.", "ops"],
  ])("%s → %s", (step, who) => {
    expect(lifts(step)).toBe(who);
    expect(lifts(step, "partial")).toBe(who);
  });

  test.each([
    // A person's step, an agent only named in it.
    "A Ana aprova a arte para o Operador publicar.",
    "Você libera a pasta do Operador.",
    "Uma pessoa precisa conectar o Instagram do Operador.",
    "Conectar uma IA à Rosa nas configurações.",
    "Sign in to the hosting account so @operador can continue.",
    // The name is a thing there, or its part is done.
    "A Copy aprovada pela cliente.",
    "Copy final da campanha.",
    "a copy do carrossel precisa do seu ok.",
    "O Operador já publicou; falta você conferir.",
    "O Operador enviou o arquivo; falta a sua aprovação.",
    // Somebody else, or nobody.
    "O operadorzinho do cliente precisa liberar.",
    "O fornecedor manda a nota.",
    "none",
  ])("a person's, or nobody's: %s", (step) => {
    expect(lifts(step)).toBeNull();
  });

  test("read only on an answer that didn't finish, and only from its Unblock line", () => {
    expect(lifts("O Operador publica o arquivo.", "done")).toBeNull();
    expect(unblockStep("Falta o Operador publicar.")).toBe("");
    const long = `**Status:** partial\n**Result:** o Operador já subiu metade.\n**Unblock:** A Ana aprova a capa.\n\nO Operador publica depois.`;
    expect(unblockStep(long)).toBe("A Ana aprova a capa.");
    expect(whoLifts(long, TEAM)).toBeNull();
    expect(whoLifts("Status: blocked\nUnblock: O Operador libera a pasta.\nEvidence: Rosa", TEAM)?.id).toBe("ops");
  });

  test("told by a call to it, whatever came of it, or by a reply that opens calling it", () => {
    const tell = (agent: string) => ({ name: "tell_agent", input: { agent, message: "publica" } });
    expect(untoldLifters([], [], "ok")).toEqual([]);
    expect(untoldLifters(["@operador", "@rosa"], [], "O Operador publica.")).toEqual(["@operador", "@rosa"]);
    expect(untoldLifters(["@operador", "@rosa"], [tell("Operador")], "ok")).toEqual(["@rosa"]);
    expect(untoldLifters(["@operador"], [{ name: "ask_agent", input: { agent: "@operador" } }], "ok")).toEqual([]);
    expect(
      untoldLifters(
        ["@operador"],
        [{ name: "use_tool", input: { tool: "tell_agent", arguments: { agent: "operador" } } }],
        "ok",
      ),
    ).toEqual([]);
    expect(untoldLifters(["@operador"], [], "@operador publica o arquivo, por favor.")).toEqual([]);
    expect(untoldLifters(["@operador"], [], "Falta o @operador publicar.")).toEqual(["@operador"]);
  });
});

// ── End to end: @dev asks @infra, whose block @ops can lift ──────────────────

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

const textOf = (req: ModelRequest) => JSON.stringify(req.messages);
const lastText = (req: ModelRequest) => JSON.stringify(req.messages.at(-1)?.content);
const isAgent = (req: ModelRequest, name: string) =>
  JSON.stringify(req.system).includes(`You are ${name} (@${name.toLowerCase()})`);
const say = (text: string) => ({ chunks: [text] });
const call = (name: string, input: Record<string, unknown>) => ({ chunks: [], toolUses: [{ name, input }] });

/** @dev asks @infra for the page; `step` is what @infra's answer waits on, `dev` how @dev goes on from that answer. */
async function team(step: string, dev: (req: ModelRequest, nudged: boolean) => ReturnType<typeof say>) {
  f = await setup({
    askAgent: true,
    judge: (kind) => (kind === "note_reply" ? 0.9 : undefined),
    reply: (req) => {
      if (isAgent(req, "Infra")) return say(blocked(step));
      if (isAgent(req, "Ops")) return say("Status: done\nResult: página no ar.\nEvidence: abriu\nUnblock: none");
      const last = lastText(req);
      if (last.includes("página no ar")) return say("A página está no ar.");
      if (textOf(req).includes("Reply to your question to @infra")) return dev(req, last.includes("waits on @ops"));
      if (last.includes("tool_result")) return say("Pedi ao Infra.");
      return call("ask_agent", { agent: "@infra", question: "Publica a página nova?" });
    },
  });
  for (const name of ["Infra", "Ops"]) {
    await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name, handle: name.toLowerCase(), role: "Operations", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
  }
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
    body: "@dev publica a página nova",
  });
  await drainOutbox(f.db, f.handlers);
  const messages = await f.db
    .select()
    .from(schema.messages)
    .orderBy(asc(schema.messages.createdAt), asc(schema.messages.id));
  const here = messages.filter((m) => m.channelId === f.general.id);
  const agents = await f.db.select().from(schema.agents);
  const steps = await f.db.select().from(schema.agentRunSteps);
  return {
    posts: here.filter((m) => m.authorAgentId && !m.meta.notice).map((m) => m.body),
    notices: here.filter((m) => m.meta.notice).map((m) => m.meta as Record<string, unknown>),
    told: (await f.db.select().from(schema.agentConsultations))
      .filter((c) => c.kind === "note")
      .map((c) => agents.find((a) => a.id === c.targetAgentId)?.handle),
    nudged: steps.filter((s) => typeof s.data.nudged === "string").map((s) => s.data.nudged),
  };
}

describe("a colleague's block a teammate can lift", () => {
  test("the agent that asked is told who can, tells it, and the person hears who has it", async () => {
    let read = "";
    const r = await team("O Ops libera a porta 443.", (req) => {
      if (lastText(req).includes("tool_result")) return say("O Infra parou na porta 443; o Ops já está nisso.");
      read = lastText(req);
      return call("tell_agent", { agent: "@ops", message: "Libera a porta 443 para o Infra publicar a página." });
    });
    expect(read).toContain("This block isn't the person's to pass on: @ops can lift it.");
    expect(r.told).toEqual(["ops"]);
    expect(r.nudged).toEqual([]);
    expect(r.posts).toEqual([
      "Pedi ao Infra.",
      "O Infra parou na porta 443; o Ops já está nisso.",
      "A página está no ar.",
    ]);
  });

  test("left to the person all the same: never posted, it tells the teammate", async () => {
    const r = await team("O Ops libera a porta 443.", (req, nudged) => {
      if (lastText(req).includes("tool_result")) return say("O Infra parou na porta 443; o Ops já está nisso.");
      return nudged
        ? call("tell_agent", { agent: "@ops", message: "Libera a porta 443 para o Infra publicar a página." })
        : say("O Infra parou: o Ops precisa liberar a porta 443.");
    });
    expect(r.nudged).toEqual(["unblock"]);
    expect(r.told).toEqual(["ops"]);
    expect(r.posts).toEqual([
      "Pedi ao Infra.",
      "O Infra parou na porta 443; o Ops já está nisso.",
      "A página está no ar.",
    ]);
  });

  test("once only: an agent that still leaves it to the person is posted as it wrote", async () => {
    const r = await team("O Ops libera a porta 443.", () => say("O Infra parou: o Ops precisa liberar a porta 443."));
    expect(r.nudged).toEqual(["unblock"]);
    expect(r.told).toEqual([]);
    expect(r.posts).toEqual(["Pedi ao Infra.", "O Infra parou: o Ops precisa liberar a porta 443."]);
  });

  test("a person's step goes to the person, as before", async () => {
    const r = await team("A Ana aprova a página para o Ops publicar.", () =>
      say("O Infra parou: falta a Ana aprovar a página."),
    );
    expect(r).toMatchObject({ nudged: [], told: [] });
    expect(r.posts).toEqual(["Pedi ao Infra.", "O Infra parou: falta a Ana aprovar a página."]);
    expect(JSON.stringify(r.notices)).not.toContain("unblock");
    expect(noticeText(r.notices[0], true)).toContain("action straight to the person");
  });

  test("the step is its own: it reads so, and nobody else is told", async () => {
    const r = await team("O Dev manda o arquivo da página.", () => say("Mandei o arquivo ao Infra."));
    expect(noticeText(r.notices[0], true)).toContain("What @infra waits on is yours to do, not the person's");
    expect(r).toMatchObject({ nudged: [], told: [] });
  });
});

test("the nudge names who to tell and leaves a way out", () => {
  expect(unblockNudge(["@ops", "@rosa"])).toContain("waits on @ops, @rosa, not on the person");
  expect(unblockNudge(["@ops"])).toContain("If only a person can do it after all, say that instead.");
});
