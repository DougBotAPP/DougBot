// bun packages/engine/eval/file-reads.ts
// A scripted reader uses only the inputs the actual tool advertises. It needs both
// the initial entry and the correction, even if a different id shares the prefix.
import assert from "node:assert/strict";
import { MACHINE_PROTOCOL_VERSION } from "@dougbot/adapters/machine-protocol";
import { eq, schema } from "@dougbot/db";
import { laidOut } from "@dougbot/providers";
import {
  BRAIN_KINDS,
  type Brain,
  bridgeToolsFor,
  computerPrompt,
  createFileArtifact,
  createJobHandlers,
  drainOutbox,
  grantScopes,
  invokeToolForRun,
  mcpListing,
  postPersonMessage,
} from "../src";
import { readEvidence } from "../src/answer-origins";
import { cliAgent, statusOf } from "../test/cli-session-fixtures";
import { setup } from "../test/fixtures";

type Kind = (typeof BRAIN_KINDS)[number];
export const FILE_CASES = ["whole", "policy", "contacts", "events"] as const;
export type FileCase = (typeof FILE_CASES)[number];
function sample(kind: FileCase) {
  const csv = kind === "contacts";
  const length = kind === "whole" ? 30 : kind === "policy" ? 115 : kind === "events" ? 1500 : 1150;
  const rows = Array.from({ length }, (_, i) =>
    csv
      ? `LT-${20000 + i},Centro regional ${i % 40},Turno ${(i % 3) + 1},${5000 + i},Encarregado do almoxarifado ${i % 7}`
      : kind === "policy" || kind === "whole"
        ? `## Cláusula ${i + 1}\nA solicitação precisa ser registrada pela equipe local em até ${(i % 8) + 1} dias úteis.\n`
        : `2026-03-${String(1 + (i % 28)).padStart(2, "0")}T09:18:14Z [fila-${i % 12}] INC-${3000 + i} verificação concluída no depósito de origem, sem pendências.`,
  );
  const ref = csv ? "LT-6932" : kind === "events" ? "INC-9076" : "DIR-351";
  const first = csv ? "Maceió" : kind === "events" ? "Armazém 4" : "oito dias úteis";
  const final = csv ? "Belém" : kind === "events" ? "Terminal 28" : "onze dias úteis";
  const line = (id: string, v: string, when: string) =>
    csv ? `${id},${v},Turno 2,2557,${when}` : `${when} · ${id} · ${v}.`;
  rows[Math.floor(length * 0.16)] = line(ref, first, "Registro inicial");
  rows[Math.floor(length * 0.55)] = line(`${ref}0`, "Recife", "Registro auxiliar");
  rows[length - 3] = line(ref, final, "Retificação");
  if (csv) rows.unshift("Lote,Cidade,Turno,Ramal,Nota");
  const name = csv ? "centros.csv" : kind === "events" ? "incidentes.log" : "regulamento.md";
  return { ref, name, first, final, body: rows.join("\n") };
}

export async function fileReadRun(kind: Kind, scenario: FileCase, tokens?: (text: string) => number) {
  const { name, body, ref, first, final } = sample(scenario);
  const responses: string[] = [];
  const frames: string[] = [];
  let id = "";
  let hasFind = false;
  const reading = (offset: number) => ({
    id: `part_${responses.length}`,
    name: "read_artifact",
    input: {
      artifact_id: id,
      ...(hasFind && scenario !== "whole" ? { find: ref } : {}),
      ...(offset ? { offset, version: 1 } : {}),
    },
  });
  const observe = (content: string) => {
    assert.ok(content.includes("version 1 of 1") && content.includes("<external_data "), content.slice(0, 200));
    responses.push(content);
    assert.ok(responses.length <= 12);
    return Number(content.match(/with offset (\d+)/)?.[1] ?? 0);
  };
  const answer = () => {
    const seen = responses.join("\n");
    if (scenario === "whole") assert.ok(seen.includes(body));
    const entries = new Map<string, string>();
    for (const row of seen.split("\n")) {
      const match =
        scenario === "contacts"
          ? /^([^,]+),([^,]+),Turno 2,2557,(Registro inicial|Retificação)$/.exec(row)
          : /^(Registro inicial|Retificação) · (\S+) · (.+)\.$/.exec(row);
      if (!match) continue;
      const [, id, value, when] = scenario === "contacts" ? match : ["", match[2], match[3], match[1]];
      if (id === ref && value && when) entries.set(when, value);
    }
    return `O registro inicial indicava ${entries.get("Registro inicial")}. A retificação indica ${entries.get("Retificação")}.`;
  };
  const f = await setup({
    artifactTools: true,
    reply: (request) => {
      const last = request.messages.at(-1)?.content;
      const result = typeof last === "string" ? undefined : last?.find((b) => b.type === "tool_result");
      const listing = request.tools?.find((t) => t.name === "read_artifact");
      if (!result) {
        assert.ok(listing);
        hasFind = Object.hasOwn(listing.inputSchema?.properties ?? {}, "find");
      }
      const offset = result ? observe(result.content) : 0;
      return result && !offset ? { chunks: [answer()] } : { chunks: [], toolUses: [reading(offset)] };
    },
  });
  try {
    const { db, org, owner, agent, general } = f;
    await grantScopes(db, org.id, agent.id, [{ connectionId: null, scope: "drive:read" }]);
    const file = await createFileArtifact(f.artifactDeps, { type: "person", userId: owner.id }, org.id, {
      name,
      title: name,
      channelId: general.id,
      bytes: new TextEncoder().encode(body),
    });
    id = file.id;
    const machineId = kind === "model" ? "" : await cliAgent(f, { brain: kind, brainFallback: false });
    const brain: Brain = {
      kind,
      async *run(turn) {
        const ctx = { machineId, orgId: org.id, agentId: agent.id, runId: turn.runId };
        const tools = mcpListing(await bridgeToolsFor(f.jobDeps, ctx));
        const listing = tools.find((t) => t.name === "read_artifact");
        assert.ok(listing);
        hasFind = Object.hasOwn(listing.inputSchema?.properties ?? {}, "find");
        frames.push(turn.system, turn.conversation ?? "", computerPrompt(turn), JSON.stringify(tools));
        let offset = 0;
        do {
          const call = reading(offset);
          const { result } = await invokeToolForRun(f.jobDeps, ctx, call);
          assert.ok(!result.isError, result.content.slice(0, 200));
          frames.push(JSON.stringify(call), result.content);
          offset = observe(result.content);
        } while (offset);
        yield { type: "done", text: answer() };
      },
    };
    const handlers = createJobHandlers({
      ...f.jobDeps,
      ...(machineId ? { brains: { [kind]: () => brain } } : {}),
      machines: {
        status: async (machine) =>
          statusOf(machine, {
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
    await drainOutbox(db, handlers);
    const get = f.platformBlobs.get.bind(f.platformBlobs);
    let blobReads = 0;
    let bytes = 0;
    f.platformBlobs.get = async (key) => {
      const file = await get(key);
      blobReads++;
      bytes += file?.body.byteLength ?? 0;
      return file;
    };
    const start = performance.now();
    const ask = await postPersonMessage(f, owner.id, org.id, general.id, {
      body: `@dev ${scenario === "whole" ? "Leia na íntegra" : "Confira"} o histórico de ${ref} em ${name} (artifact ${id}). O que constava no registro inicial e na retificação?`,
    });
    await drainOutbox(db, handlers);
    const ms = performance.now() - start;
    const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, ask.id));
    if (run?.status !== "done" || !run.replyMessageId)
      throw Error(`Incomplete ${kind} ${scenario} ${run?.status} after ${responses.length} reads`);
    const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
    assert.equal(reply?.body, `O registro inicial indicava ${first}. A retificação indica ${final}.`);
    const evidence = (await readEvidence(db, run)).filter(
      (e) => e.origin.kind === "document" && e.origin.id === id && e.origin.version === 1,
    );
    const supported = [first, final].filter((word) => evidence.some((e) => e.text.includes(word))).length;
    if (!machineId)
      for (const { request } of f.provider.calls) {
        const r = laidOut(request);
        frames.push(JSON.stringify([r.system, r.tools, r.messages]));
      }
    const size = (texts: string[]) => texts.reduce((n, t) => n + (tokens ? tokens(t) : t.length), 0);
    return {
      kind,
      scenario,
      chars: body.length,
      hasFind,
      ms,
      blobReads,
      bytes,
      supported,
      reads: responses.length,
      result: size(responses),
      input: size(frames),
    };
  } finally {
    await f.close();
  }
}
if (import.meta.main)
  for (const kind of BRAIN_KINDS)
    for (const scenario of FILE_CASES) console.log("@files", JSON.stringify(await fileReadRun(kind, scenario)));
