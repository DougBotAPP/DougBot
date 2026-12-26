import { expect, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters";
import { schema } from "@dougbot/db";
import { systemText } from "@dougbot/providers";
import { turnsWorld } from "../eval/turns";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createJobHandlers,
  drainOutbox,
  getArtifact,
  invokeToolForRun,
  listArtifacts,
  postPersonMessage,
} from "../src";
import { driveRequest } from "../src/tools/drive-request";
import { cliAgent, statusOf } from "./cli-session-fixtures";
import { addMember, setup } from "./fixtures";

test("only an explicit new file with the ordinary destination gets the shorter form", () => {
  for (const [request, kind] of [
    ["@dev Crie uma tabela no Drive com pedido e portão.", "table"],
    ["Please create a table in Drive with Order and Gate.", "table"],
    ["Crea una tabla en el Drive con los últimos datos.", "table"],
    ["Gere um documento no Drive com os próximos passos.", "document"],
    ["Prepare a diagram in Drive from the notes.", "diagram"],
  ] as const)
    expect(driveRequest(request)).toBe(kind);
  for (const text of [
    "Crie uma tabela",
    "Crie uma planilha no Drive",
    "Mova um documento no Drive",
    "Create a shared document in Drive",
    "Crie uma tabela no Google Drive",
    "Crie uma tabela no Drive e salve uma cópia no Excel",
    "Não crie uma tabela no Drive",
    "Create a table in Drive and a document",
    "Crie uma tabela com resultados para todos no Drive",
    "Crie uma tabela com pedidos e publique no Drive",
    "Crie uma tabela no Drive\ncom 100 linhas",
    ...[
      "compartilhado",
      "para o time",
      "para toda a empresa",
      "da equipe",
      "na pasta Janeiro",
      "para todos",
      "e envie para @rui",
      "e publique",
      "para a organização",
      "como rascunho",
      "em https://example.org",
      "em PDF",
      "e edite o código",
    ].map((x) => `Crie uma tabela no Drive ${x}.`),
    ...[
      "for everyone",
      "for my team",
      "in the folder Project",
      "shared with all",
      "as a draft",
      "and post a link",
      "and update my project",
    ].map((x) => `Create a table in Drive ${x}.`),
  ])
    expect(driveRequest(text), text).toBeUndefined();
});

type Listed = { name: string; inputSchema?: unknown };
const checkForm = (tools: readonly Listed[], type: "table" | "diagram", cli: boolean) => {
  const create = tools.find((t) => t.name === "create_artifact");
  if (!create) throw new Error("Missing file creator");
  const props = (create.inputSchema as { properties: Record<string, unknown> }).properties;
  expect(Object.keys(props).sort()).toEqual(
    [
      "title",
      "kind",
      ...(type === "table" ? ["columns", "rows"] : ["mermaid"]),
      ...(cli ? [] : ["final_reply"]),
    ].sort(),
  );
  expect(props.kind).toMatchObject({ enum: [type] });
  const names = tools.map((t) => t.name);
  for (const t of [
    "ask_user",
    "load_skill",
    "run_code",
    "search_context",
    "say_now",
    ...(cli ? ["upload_file", "tool_call", "tool_describe", "tool_search"] : ["find_tools", "use_tool"]),
  ])
    expect(names).toContain(t);
  for (const t of ["create_issue", "create_skill", "update_skill", "react", "remember"]) expect(names).not.toContain(t);
};

const table = { kind: "table", title: "Destinos", columns: ["ID", "Portão"], rows: [["PX-927", "G1"]] };

test("a small catalog saves a document and a diagram with their own fields, then accepts a folder", async () => {
  const requests = [
    {
      body: "@dev Crie um documento no Drive com a ata.",
      content: { kind: "document", markdown: "Reunião de terça." },
    },
    {
      body: "@dev Create a diagram in Drive from the notes.",
      content: { kind: "diagram", mermaid: "graph TD\n A-->B" },
    },
    { body: "@dev Crie um documento no Drive na pasta Atas.", content: { kind: "document", markdown: "Ata final." } },
  ];
  let step = 0;
  const world = await setup({
    artifactTools: true,
    toolsOnDemand: true,
    reply: (req) => {
      if (!req.tools?.length || JSON.stringify(req.messages.at(-1)).includes("tool_result")) return { chunks: ["Ok."] };
      const input = { ...requests[step]?.content, title: `Entrega ${step}`, ...(step === 2 ? { folder: "Atas" } : {}) };
      return { chunks: [], toolUses: [{ id: `save-${step}`, name: "create_artifact", input }] };
    },
  });
  try {
    const { db, org, owner, general } = world;
    for (const { body, content } of requests) {
      const before = world.provider.calls.length;
      await postPersonMessage(world, owner.id, org.id, general.id, { body });
      await drainOutbox(db, world.handlers);
      const tools = world.provider.calls.slice(before).find((c) => c.request.tools?.length)?.request.tools;
      const form = tools?.find((t) => t.name === "create_artifact")?.inputSchema;
      if (step === 2) expect(form).toHaveProperty("properties.folder");
      else {
        expect(form).not.toHaveProperty("properties.folder");
        expect(form).toHaveProperty("required", ["title", "kind", content.kind === "diagram" ? "mermaid" : "markdown"]);
      }
      const saved = (await db.select().from(schema.artifacts)).find((f) => f.title === `Entrega ${step}`);
      if (!saved) throw Error(`Missing ${content.kind}`);
      const file = await getArtifact(world.artifactDeps, { type: "person", userId: owner.id }, org.id, saved.id);
      expect(file.content).toMatchObject(content);
      expect(!!file.folderId).toBe(step === 2);
      step++;
    }
  } finally {
    await world.close();
  }
}, 60000);

for (const kind of BRAIN_KINDS)
  test(`${kind} validates the advertised file form in a DM, keeps discovery, then restores full work`, async () => {
    const world = await turnsWorld({ reply: () => ({ chunks: ["Ok."] }) });
    try {
      const { db, dm, owner, org, agent } = world;
      const bob = await addMember(db, org.id, "member", "bia");
      const cli = kind !== "model";
      const machineId = cli ? await cliAgent(world, { brain: kind, brainFallback: false }) : "";
      const menus: Listed[][] = [];
      const turnNotes: string[] = [];
      const sessions: ({ id: string; resume: boolean } | undefined)[] = [];
      const brain: Brain = {
        kind,
        async *run(turn) {
          const id = { machineId, orgId: org.id, agentId: agent.id, runId: turn.runId };
          const listed = await bridgeToolsFor(world.jobDeps, id);
          menus.push(listed);
          turnNotes.push(computerPrompt(turn));
          sessions.push(turn.session ? { id: turn.session.id, resume: !!turn.session.resume } : undefined);
          if (menus.length === 1) {
            expect(turn.system).toContain("# Approvals");
            expect(turn.system).toContain("# Security & data");
            expect(turn.system).toContain("Answer briefly.");
            expect(turn.readAnswer).not.toBe(true);
            const describe = await invokeToolForRun(world.jobDeps, id, {
              id: "describe",
              name: "tool_describe",
              input: { names: ["create_artifact", "create_skill", "edit_instructions"] },
            });
            const items = JSON.parse(describe.result.content);
            expect(items.map((x: Listed) => x.name)).toEqual(["create_artifact", "create_skill", "edit_instructions"]);
            expect(items[0].inputSchema).toEqual(listed.find((t) => t.name === "create_artifact")?.inputSchema);
            for (const request of [
              { id: "direct", name: "create_artifact", input: { ...table, shared_drive: true } },
              {
                id: "through",
                name: "tool_call",
                input: { name: "create_artifact", arguments: { ...table, folder: "Unexpected" } },
              },
              {
                id: "nested",
                name: "tool_call",
                input: {
                  name: "use_tool",
                  arguments: { tool: "create_artifact", arguments: { ...table, shared_drive: true } },
                },
              },
            ]) {
              const bad = await invokeToolForRun(world.jobDeps, id, request);
              expect(bad.code).toBe("tool.invalid_input");
            }
            expect(await db.select().from(schema.artifacts)).toHaveLength(0);
            const ok = await invokeToolForRun(world.jobDeps, id, { id: "ok", name: "create_artifact", input: table });
            expect(ok.result.isError).toBeFalsy();
          }
          yield { type: "done", text: "Ok." };
        },
      };
      const handlers = createJobHandlers({
        ...world.jobDeps,
        ...(cli ? { brains: { [kind]: () => brain } } : {}),
        machines: {
          status: async (id) =>
            statusOf(id, {
              orgId: org.id,
              os: "linux",
              protocol: MACHINE_PROTOCOL_VERSION,
              executors: {
                [kind === "claude_code" ? "claude" : kind]: { version: "1.5.23", loggedIn: true },
                detectedAt: new Date().toISOString(),
              },
            }),
        },
      });
      for (const body of [
        "Crie uma tabela no Drive com ID e portão de PX-927.",
        "Create a diagram in Drive with the workflow.",
        "Crie um documento no Drive compartilhado para o time.",
        "Crie uma habilidade de revisão.",
      ]) {
        const before = world.provider.calls.length;
        await postPersonMessage(world, owner.id, org.id, dm.id, { body });
        await drainOutbox(db, handlers);
        if (!cli) {
          const req = world.provider.calls.slice(before).find((c) => c.request.tools?.length)?.request;
          expect(req).toBeDefined();
          expect(systemText(req?.system ?? "")).toContain("# Approvals");
          menus.push([...(req?.tools ?? [])]);
        }
      }
      expect(menus).toHaveLength(4);
      checkForm(menus[0] ?? [], "table", cli);
      checkForm(menus[1] ?? [], "diagram", cli);
      for (const full of menus.slice(2)) {
        expect(full.map((t) => t.name)).toContain("create_skill");
        expect(full.find((t) => t.name === "create_artifact")?.inputSchema).toHaveProperty("properties.shared_drive");
      }
      if (cli) {
        expect(turnNotes[0]).toContain("create_skill");
        expect(turnNotes[0]).toContain("edit_instructions");
        expect(turnNotes[2]).not.toContain("# What you can do");
        expect(turnNotes[2]).not.toContain("## Also available via tool_search");
        expect(sessions.map((s) => s?.resume)).toEqual([false, true, true, true]);
        expect(sessions[1]?.id).toBe(sessions[0]?.id);
        expect(sessions[2]?.id).toBe(sessions[1]?.id);
        expect(sessions[3]?.id).toBe(sessions[2]?.id);
        const files = await db.select().from(schema.artifacts);
        expect(files).toHaveLength(1);
        expect(files[0]?.channelId).toBe(dm.id);
        expect(await listArtifacts(db, { type: "person", userId: bob.id }, org.id, {})).toHaveLength(0);
      }
    } finally {
      await world.close();
    }
  }, 90000);

test("the API applies the same form to use_tool and direct calls until a new message changes the request", async () => {
  const attempts = [
    { name: "create_artifact", input: { ...table, shared_drive: true } },
    { name: "use_tool", input: { tool: "create_artifact", arguments: { ...table, shared_drive: true } } },
    { name: "create_artifact", input: table },
  ];
  const results: string[] = [];
  let sent = 0;
  const world = await turnsWorld({
    reply: (req) => {
      if (!req.tools?.length) return { chunks: ["ok"] };
      const text = JSON.stringify(req.messages.at(-1)?.content);
      if (text.includes("tool_result")) results.push(text);
      const call = attempts[sent++];
      return call ? { chunks: [], toolUses: [{ id: `request-${sent}`, ...call }] } : { chunks: ["Pronto."] };
    },
  });
  try {
    const { db, dm, owner, org } = world;
    const bob = await addMember(db, org.id, "member", "bia");
    await postPersonMessage(world, owner.id, org.id, dm.id, {
      body: "Crie uma tabela no Drive com ID e portão de PX-927.",
    });
    await drainOutbox(db, world.handlers);
    expect(results[0]).toContain("Invalid input");
    expect(results[1]).toContain("Invalid input");
    expect(results[2]).toContain("Saved");
    const files = await db.select().from(schema.artifacts);
    expect(files).toHaveLength(1);
    expect(files[0]?.channelId).toBe(dm.id);
    expect(await listArtifacts(db, { type: "person", userId: bob.id }, org.id, {})).toHaveLength(0);
  } finally {
    await world.close();
  }
}, 60000);

test("a second message before dispatch restores the normal creation schema on the bridge", async () => {
  const world = await turnsWorld();
  try {
    const { db, dm, org, owner, agent } = world;
    const machineId = await cliAgent(world, { brain: "claude_code", brainFallback: false });
    let claimed = false;
    const delivered: Listed[] = [];
    const describe = async (runId: string) => {
      const items = await bridgeToolsFor(world.jobDeps, { orgId: org.id, agentId: agent.id, runId, machineId });
      const create = items.find((t) => t.name === "create_artifact");
      if (create) delivered.push(create);
    };
    const handlers = createJobHandlers({
      ...world.jobDeps,
      machines: {
        status: async (id) => {
          if (!claimed) {
            claimed = true;
            await postPersonMessage(world, owner.id, org.id, dm.id, { body: "Use o Drive compartilhado da equipe." });
          }
          return statusOf(id, { orgId: org.id, protocol: MACHINE_PROTOCOL_VERSION });
        },
      },
      brains: {
        claude_code: () => ({
          kind: "claude_code",
          async *run(turn) {
            await describe(turn.runId);
            yield { type: "done", text: "Ok." };
          },
        }),
      },
    });
    await postPersonMessage(world, owner.id, org.id, dm.id, { body: "Crie um documento no Drive com o resumo." });
    await drainOutbox(db, handlers);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.inputSchema).toHaveProperty("properties.shared_drive");
  } finally {
    await world.close();
  }
}, 60000);
