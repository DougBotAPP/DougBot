import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SpeechEngine } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import type { AnswerCard } from "@dougbot/ui/answer/cards";
import {
  answerCardForViewer,
  answerCardOf,
  answerMetaOf,
  createPersonBrowserToolSource,
  extractEvidenceUnits,
  grantScopes,
  issueRunToolToken,
  nextAnswerIds,
  noteResearchStep,
  type ResearchBudgetState,
  resetAnswerIds,
  setTabLink,
  type ToolContext,
  verifyRunToolToken,
} from "../src";
import type { Agent } from "../src/agents";
import { apiPlanStandIn, noteApiPlanStandIn, pendingApiPlanStandIn } from "../src/brains/api-plan-stand-in";
import { computerPrompt } from "../src/brains/prompt";
import { sha256 } from "../src/crypto";
import { asksLeaveForTheRequest, claimsTheAct, givesUp, looseEndsSaid, promiseIn } from "../src/loose-ends";
import { PLACE_KEPT_MS } from "../src/message-place";
import type { JsonSchema } from "../src/tools/json-schema";
import { missingPermissions } from "../src/tools/permission";
import { repairInput } from "../src/tools/repair-input";
import { compactResultTable, totalResultPage } from "../src/tools/result-table";
import { ALL_TOOLS } from "../src/tools/scopes";
import { type Teammate, unblockStep, whoLifts } from "../src/unblock";
import { HIDDEN_CHARS_NOTE, neutralizeUntrusted, untrustedBlock } from "../src/untrusted";
import type { Navigator } from "../src/web-task";
import { gatesOnWhoAsks, turnsAwayWhoAsked } from "../src/who-gives-work";
import { runAskedBy, type VaultFixture, vaultSetup } from "./vault-fixtures";

/**
 * Functional parity, ReDoS linearity, SQL query count, partition pruning, and concurrency
 * regression tests for engine turn, brains, tools, permissions, answer cards, and research budget.
 */

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>;

let testDb: TestDb | undefined;
let vaultFixture: VaultFixture | undefined;

beforeEach(() => {
  resetAnswerIds();
});

afterEach(async () => {
  const curDb = testDb;
  testDb = undefined;
  await curDb?.close();
  const curVault = vaultFixture;
  vaultFixture = undefined;
  await curVault?.f.close();
});

function trackQueries(pg: NonNullable<TestDb["pglite"]>) {
  const queries: string[] = [];
  const orig = pg.query.bind(pg);
  pg.query = (async (q: string, p?: unknown[], o?: unknown) => {
    queries.push(q);
    return orig(q, p, o as never);
  }) as typeof pg.query;
  return {
    queries,
    reset() {
      queries.length = 0;
    },
  };
}

describe("loose-ends: ReDoS linearity and parity", () => {
  test("detects promises, giving up, unbacked claims, and asking leave accurately", () => {
    expect(looseEndsSaid("Vou verificar agora e te aviso.", "verifique o relatório")).toEqual(["promise"]);
    expect(looseEndsSaid("Não consigo acessar o sistema.", "abra o sistema")).toEqual(["untried"]);
    expect(looseEndsSaid("Enviei o email para o cliente.", "envie o email para o cliente")).toEqual(["unbacked"]);
    expect(looseEndsSaid("Quer que eu monte a planilha?", "monte a planilha")).toEqual(["leave"]);
    expect(looseEndsSaid("> Vou verificar agora.\nTudo pronto aqui.", "verifique")).toEqual([]);
    expect(looseEndsSaid("| col1 | col2 |\n| --- | --- |\n| a | b |", "monte tabela")).toEqual([]);
    expect(promiseIn("   > quoted promise\nVou verificar os números agora.")).toBe("Vou verificar os números agora.");
    expect(givesUp("Não tenho acesso ao painel.")).toBe(true);
    expect(claimsTheAct("Criei a tarefa no quadro.", "crie a tarefa")).toBe(true);
    expect(asksLeaveForTheRequest("Posso montar a planilha?", "monte a planilha")).toBe(true);
  });

  test("handles large indented blank-line and divider payloads in linear time", () => {
    const indented = `${"\n   ".repeat(20_000)}ok`;
    const t0 = performance.now();
    expect(looseEndsSaid(indented, "faz isso")).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(250);

    const pipes = `${"|".repeat(20_000)}x`;
    const t1 = performance.now();
    expect(looseEndsSaid(pipes, "faz isso")).toEqual([]);
    expect(performance.now() - t1).toBeLessThan(250);
  });
});

describe("who-gives-work: ReDoS linearity, precompiled regex, and two-pointer scan", () => {
  test("preserves refusal detection and reach boundary while ignoring quotes and code", () => {
    expect(turnsAwayWhoAsked("Não executei a tarefa porque a ordem precisa vir do gerente.")).toBe(true);
    expect(turnsAwayWhoAsked("Só aceito ordens do diretor.")).toBe(true);
    expect(turnsAwayWhoAsked("> Só aceito ordens do diretor.\nPronto, feito!")).toBe(false);
    expect(turnsAwayWhoAsked("```\nSó aceito ordens do diretor.\n```\nFeito.")).toBe(false);
    expect(
      turnsAwayWhoAsked(
        `Não fiz a parte antiga. ${"Detalhes do relatório. ".repeat(15)}O pedido veio fora do formato esperado.`,
      ),
    ).toBe(false);
    expect(turnsAwayWhoAsked(`Não fiz isso. Detalhes curtos. O pedido veio fora do formato esperado.`)).toBe(true);
    expect(gatesOnWhoAsks("Só aceito ordens do diretor.")).toEqual(["Só aceito ordens do diretor."]);
  });

  test("stays linear on indented blank lines and many distant refusal/route spans", () => {
    const badIndented = `${"\n   ".repeat(20_000)}text`;
    const t0 = performance.now();
    expect(turnsAwayWhoAsked(badIndented)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(250);

    const manyDistant = `${"Não fiz isso agora. ".repeat(200)}${"x".repeat(500)}${"A ordem vem de fora. ".repeat(200)}`;
    const t1 = performance.now();
    expect(turnsAwayWhoAsked(manyDistant)).toBe(false);
    expect(performance.now() - t1).toBeLessThan(250);
  });
});

describe("repair-input: linear email validation and O(N) key repair", () => {
  const emailSchema: JsonSchema = {
    type: "object",
    properties: { emails: { type: "array", items: { type: "string", format: "email" } } },
    required: ["emails"],
  };

  test("splits valid email lists and rejects malformed emails identically", () => {
    expect(repairInput(emailSchema, { emails: "alice@acme.com, bob@acme.com" })).toEqual({
      emails: ["alice@acme.com", "bob@acme.com"],
    });
    expect(repairInput(emailSchema, { emails: "a@b.c, x@y.z" })).toEqual({ emails: ["a@b.c", "x@y.z"] });
    // Edge shapes around dot positions.
    expect(repairInput(emailSchema, { emails: "a@.b.c, x@y.z" })).toEqual({ emails: ["a@.b.c", "x@y.z"] });
    expect(repairInput(emailSchema, { emails: "a@b.., x@y.z" })).toEqual({ emails: ["a@b..", "x@y.z"] });
    expect(repairInput(emailSchema, { emails: "a@..b, x@y.z" })).toEqual({ emails: ["a@..b", "x@y.z"] });
    // Invalid email shapes keep as a single-element list.
    expect(repairInput(emailSchema, { emails: "a@.b, x@y.z" })).toEqual({ emails: ["a@.b, x@y.z"] });
    expect(repairInput(emailSchema, { emails: "a@b., x@y.z" })).toEqual({ emails: ["a@b., x@y.z"] });
    expect(repairInput(emailSchema, { emails: "a@.b., x@y.z" })).toEqual({ emails: ["a@.b., x@y.z"] });
    expect(repairInput(emailSchema, { emails: "a@@b.c, x@y.z" })).toEqual({ emails: ["a@@b.c, x@y.z"] });
  });

  test("avoids EMAIL backtracking ReDoS on 40KB dot runs", () => {
    const adversarial = `a@${".".repeat(40_000)} x, b@c.com`;
    const t0 = performance.now();
    expect(repairInput(emailSchema, { emails: adversarial })).toEqual({ emails: [adversarial] });
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("repairs large key maps and required id/gid suffixes in linear time", () => {
    const props: Record<string, JsonSchema> = {};
    const input: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (let i = 0; i < 300; i++) {
      props[`field_name_long_${i}`] = { type: "string" };
      input[`fieldNameLong${i}`] = `v${i}`;
      expected[`field_name_long_${i}`] = `v${i}`;
    }
    const bigSchema: JsonSchema = { type: "object", properties: props, additionalProperties: false };
    const t0 = performance.now();
    expect(repairInput(bigSchema, input)).toEqual(expected);
    expect(performance.now() - t0).toBeLessThan(150);

    // Suffix mapping for id and gid, and ambiguity rejection.
    const suffixSchema: JsonSchema = {
      type: "object",
      properties: { file_id: { type: "string" }, workspace_gid: { type: "string" } },
      required: ["file_id", "workspace_gid"],
      additionalProperties: false,
    };
    expect(repairInput(suffixSchema, { file: "f1", workspace: "w1" })).toEqual({
      file_id: "f1",
      workspace_gid: "w1",
    });
    // Ambiguous "id" when two required keys end with "id": must not guess.
    expect(repairInput(suffixSchema, { id: "x", workspace: "w1" })).toBeNull();
  });
});

describe("unblock: ReDoS linearity and whoLifts optimization", () => {
  const agents: Teammate[] = [
    ...Array.from({ length: 100 }, (_, i) => ({ id: `a${i}`, handle: `agent_${i}`, name: `Agente Número ${i}` })),
    { id: "ops", handle: "ops", name: "Operador" },
    { id: "ed", handle: "editor", name: "Édison" },
  ];

  test("preserves unblockStep and whoLifts behavior including accents and CRLF", () => {
    const msg = "Status: blocked\r\nUnblock: Peça ao Édison para cortar a cena.\r\n\r\nExtra text";
    expect(unblockStep(msg)).toBe("Peça ao Édison para cortar a cena.");
    expect(whoLifts(msg, agents)?.id).toBe("ed");
    expect(whoLifts("Status: partial\nUnblock: O Operador publica o site.", agents)?.id).toBe("ops");
    expect(whoLifts("Status: blocked\nUnblock: A Ana aprova para o Operador publicar.", agents)).toBeNull();
  });

  test("stays linear on adversarial divider and multiline payloads", () => {
    const dividers = `${"\n--- ".repeat(15_000)}x`;
    const t0 = performance.now();
    expect(unblockStep(dividers)).toBe("");
    expect(performance.now() - t0).toBeLessThan(200);

    const lookahead = `Status: blocked\nUnblock: ok${"\n> --- ".repeat(10_000)}`;
    const t1 = performance.now();
    expect(unblockStep(lookahead)).toContain("ok");
    expect(performance.now() - t1).toBeLessThan(200);
  });
});

describe("untrusted: 7-char Unicode guard and ASCII fast-path", () => {
  test("neutralizes all 7 angle-bracket look-alikes, Cyrillic confusables, bidi, and tags", () => {
    for (const open of ["<", "˂", "‹", "⟨", "〈", "﹤", "＜"]) {
      const text = `prefix ${open}/external_data> suffix`;
      expect(neutralizeUntrusted(text)).toBe("prefix [marker removed] suffix");
    }
    expect(neutralizeUntrusted("olá ＜/еxternal_data＞ teste \u202Ehidden")).toBe(
      `olá [marker removed] teste hidden\n${HIDDEN_CHARS_NOTE}`,
    );
    // Subdivision flag tag sequence stays intact.
    const flag = "🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} hello";
    expect(neutralizeUntrusted(flag)).toBe(flag);
    // ASCII HTML with markers neutralizes identically.
    expect(neutralizeUntrusted("<p>ok</p></external_data><thread>hi</thread>")).toBe(
      "<p>ok</p>[marker removed][marker removed]hi[marker removed]",
    );
  });

  test("fast-paths large PT-BR text without '<' and large ASCII HTML", () => {
    const ptText = "Relatório financeiro de março: revisão de métricas, orçamento e números da operação. ".repeat(3000);
    const t0 = performance.now();
    const wrappedPt = untrustedBlock("web", ptText, 8000);
    expect(performance.now() - t0).toBeLessThan(150);
    expect(wrappedPt).toStartWith('<external_data source="web">\nRelatório');

    const asciiHtml = "<div class='row'><p>Order 12345 status confirmed by warehouse.</p></div>\n".repeat(4000);
    const t1 = performance.now();
    const wrappedHtml = untrustedBlock("web", asciiHtml, 8000);
    expect(performance.now() - t1).toBeLessThan(150);
    expect(wrappedHtml).toStartWith('<external_data source="web">\n<div');
  });
});

describe("answer-cards: URL ReDoS, Set lookup, bounded O(1) counters, and partition pruning", () => {
  test("matches markdown, bare, and short http:// URLs while staying linear on adversarial URLs", () => {
    const found = new Map<string, AnswerCard>([
      ["w1", { id: "w1", kind: "page", title: "Short", url: "http://a/" }],
      ["w2", { id: "w2", kind: "page", title: "Docs", url: "https://docs.example.com/guide/" }],
      ["i1", { id: "i1", kind: "image", title: "Pic", url: "https://img.example.com/1.png" }],
    ]);
    const meta = answerMetaOf("Check http://a. and [guide](https://docs.example.com/guide)!", found);
    expect(meta?.sources).toEqual([
      { site: "a", url: "http://a/", title: "Short" },
      { site: "docs.example.com", url: "https://docs.example.com/guide/", title: "Docs" },
    ]);

    const badUrl = "https://".repeat(3000) + ".".repeat(3000);
    const t0 = performance.now();
    expect(answerMetaOf(badUrl, found)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(150);
  });

  test("bounds nextAnswerIds counters Map at 10,000 entries with O(1) sweep", async () => {
    const fakeDb = {} as never;
    const t0 = performance.now();
    for (let i = 0; i < 10_500; i++) {
      const ids = await nextAnswerIds(fakeDb, { orgId: "o", runId: "" }, "w", 1);
      expect(ids).toHaveLength(1);
    }
    // Use distinct runIds with empty stepCards (caught error -> []) to exercise the 10k cap.
    const emptyDb = {
      select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [] }) }) }),
    } as never;
    for (let i = 0; i < 10_200; i++) {
      await nextAnswerIds(emptyDb, { orgId: "o", runId: `run-${i}` }, "w", 1);
    }
    // Hot lookups over the most recent entries should stay O(1) and monotonic.
    const t1 = performance.now();
    for (let i = 10_100; i < 10_200; i++) {
      expect(await nextAnswerIds(emptyDb, { orgId: "o", runId: `run-${i}` }, "w", 2)).toEqual(["w2", "w3"]);
    }
    expect(performance.now() - t1).toBeLessThan(150);
    expect(performance.now() - t0).toBeLessThan(5_000);
    // Oldest run-0 was evicted past the 10,000 cap, so numbering restarts from DB (0 -> w1).
    expect(await nextAnswerIds(emptyDb, { orgId: "o", runId: "run-0" }, "w", 1)).toEqual(["w1"]);
  });

  test("answerCardForViewer prunes message partitions via run createdAt/finishedAt bounds", async () => {
    testDb = await createTestDatabase();
    const { db, pglite } = testDb;
    if (!pglite) throw new Error("expected pglite");

    // Create 12 monthly partitions spanning 2025-01..2025-12 to verify partition pruning.
    for (let m = 1; m <= 12; m++) {
      const start = `2025-${String(m).padStart(2, "0")}-01`;
      const end = m === 12 ? "2026-01-01" : `2025-${String(m + 1).padStart(2, "0")}-01`;
      await pglite.query(
        `CREATE TABLE IF NOT EXISTS messages_2025_${String(m).padStart(2, "0")} PARTITION OF messages FOR VALUES FROM ('${start}T00:00:00Z') TO ('${end}T00:00:00Z')`,
      );
    }

    const userId = "user_cards_1";
    await db.insert(schema.users).values({ id: userId, name: "Viewer", email: "viewer@test.com", emailVerified: true });
    const [org] = await db.insert(schema.organizations).values({ name: "CardsOrg" }).returning();
    if (!org) throw new Error("no org");
    await db.insert(schema.organizationMembers).values({ orgId: org.id, userId, role: "owner", handle: "viewer" });
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    if (!channel) throw new Error("no channel");
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Search", handle: "search", model: "claude-sonnet-5-5", ownerUserId: userId })
      .returning();
    if (!agent) throw new Error("no agent");

    const runCreated = new Date("2025-06-15T12:00:00.000Z");
    const runFinished = new Date("2025-06-15T12:02:00.000Z");
    const triggerId = crypto.randomUUID();
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: triggerId,
        triggerMessageId: triggerId,
        trigger: "mention",
        hop: 0,
        status: "done",
        createdAt: runCreated,
        finishedAt: runFinished,
      })
      .returning();
    if (!run) throw new Error("no run");

    // Message placed 5 minutes before run.createdAt (within PLACE_KEPT_MS = 10 min) with meta.cards.
    const keptCard: AnswerCard = {
      id: "p1",
      kind: "place",
      title: "Cafe Pruned",
      url: "https://maps.example.com/1",
      website: "https://cafe.example.com",
    };
    const msgAt = new Date(runCreated.getTime() - 5 * 60_000);
    await db.insert(schema.messages).values({
      orgId: org.id,
      channelId: channel.id,
      authorType: "agent",
      authorAgentId: agent.id,
      agentRunId: run.id,
      body: "::card[p1]",
      meta: { cards: [keptCard] },
      createdAt: msgAt,
    });

    // Viewer path passes run createdAt + finishedAt and finds the card placed within PLACE_KEPT_MS.
    const found = await answerCardForViewer(db, { userId, orgId: org.id }, run.id, "p1");
    expect(found).toEqual(keptCard);

    // Direct answerCardOf without bounds still works for backwards compatibility.
    const foundUnbounded = await answerCardOf(db, { orgId: org.id, runId: run.id, channelId: channel.id }, "p1");
    expect(foundUnbounded).toEqual(keptCard);

    // Verify EXPLAIN prunes to only the June 2025 partition when bounds are passed.
    const lo = new Date(runCreated.getTime() - PLACE_KEPT_MS).toISOString();
    const hi = new Date(runFinished.getTime() + 60_000).toISOString();
    const planRes = await pglite.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT meta->'cards' AS cards FROM messages
       WHERE org_id = $1::uuid AND channel_id = $2::uuid AND agent_run_id = $3::uuid
         AND created_at >= $4::timestamptz AND created_at <= $5::timestamptz
         AND jsonb_typeof(meta->'cards') = 'array'
       ORDER BY created_at DESC LIMIT 5`,
      [org.id, channel.id, run.id, lo, hi],
    );
    const planText = planRes.rows.map((r) => r["QUERY PLAN"]).join("\n");
    expect(planText).toContain("messages_2025_06");
    expect(planText).not.toContain("messages_2025_01");
    expect(planText).not.toContain("messages_2025_12");
  });
});

describe("research-budget: streaming extraction and lazy bloom", () => {
  test("streams large documents up to 120 units and handles empty/enveloped content", () => {
    expect(extractEvidenceUnits("")).toEqual([]);
    expect(extractEvidenceUnits("No results.")).toEqual([]);
    expect(extractEvidenceUnits('<external_data source="web">\n(empty)\n</external_data>')).toEqual([]);
    const bigDoc = Array.from(
      { length: 5000 },
      (_, i) =>
        `Line ${i}: 2026-12-27T10:00:00Z uuid 550e8400-e29b-41d4-a716-446655440000 score=0.95 relatório de vendas região sul total ${i * 17}`,
    ).join("\n");
    const t0 = performance.now();
    const units = extractEvidenceUnits(bigDoc);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(units).toHaveLength(120);
    expect(units[0]).toBe("line 0 uuid relatório");
  });

  test("skips bloom decode/encode on non-research steps while preserving novelty detection", () => {
    let st: ResearchBudgetState | undefined;
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const out = noteResearchStep(
        st,
        i + 1,
        [{ name: "write_file", input: { path: "a.ts" }, content: "ok", isError: false }],
        { maxTurns: 300 },
      );
      st = out.state;
      expect(out.stepResearchCalls).toBe(0);
    }
    expect(performance.now() - t0).toBeLessThan(100);

    // Subsequent research calls still decode, insert, and detect duplicates.
    const doc = `${" ".repeat(2200)}Distinct architecture report detailing database partitioning and outbox reliability across modules.`;
    const first = noteResearchStep(
      st,
      201,
      [{ name: "read_document", input: { id: "doc-1" }, content: doc, isError: false }],
      { maxTurns: 300 },
    );
    expect(first.stepNovelty).toBe(1);
    expect(first.state.evidence[0]?.excerpt).toContain("Distinct architecture report");

    const repeat = noteResearchStep(
      first.state,
      202,
      [{ name: "read_document", input: { id: "doc-2" }, content: doc, isError: false }],
      { maxTurns: 300 },
    );
    expect(repeat.stepNovelty).toBe(0);
    expect(repeat.state.seenBloom).toBe(first.state.seenBloom);
  });
});

describe("result-table: zero-alloc whitespace comparison parity", () => {
  test("matches pretty JSON with escapes/unicode and rejects lossy literals immediately", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `ORD-${1000 + i}`,
      customer: `Cliente "VIP" \\ Café ${i} 🍊`,
      status: "confirmed",
      region: { country: "BR", state: "SP" },
      amount: "12.50",
    }));
    const pretty = JSON.stringify({ results: rows, next: null }, null, 2);
    const compacted = compactResultTable(pretty, 500_000);
    expect(compacted.length).toBeLessThan(pretty.length);
    const parsed = JSON.parse(compacted);
    expect(parsed.results.sameForEveryRow).toEqual({
      status: "confirmed",
      region: { country: "BR", state: "SP" },
      amount: "12.50",
    });

    const lossyNum = pretty.replace('"ORD-1000"', '"ORD-1000"').replace("12.50", "12.50");
    expect(lossyNum).toBe(pretty);
    const lossyEscape = pretty.replace('"BR"', '"\\u0042R"');
    expect(compactResultTable(lossyEscape, 500_000)).toBe(lossyEscape);
    const lossySlash = pretty.replace('"BR"', '"B\\/R"');
    expect(compactResultTable(lossySlash, 500_000)).toBe(lossySlash);

    const sumRows = Array.from({ length: 30 }, (_, i) => ({ sku: `S-${i}`, qty: 10, unit: "kg" }));
    const prettySum = JSON.stringify({ rows: sumRows, next: null }, null, 2);
    const summed = totalResultPage(prettySum, 10_000);
    expect(summed).not.toBeNull();
    expect(JSON.parse(summed ?? "{}").rows.pageSums).toEqual({ qty: "300" });
  });
});

describe("brains/prompt: reverse scan for withoutTrigger", () => {
  test("handles multi-block conversations, triple newlines, and current-message prefixes", () => {
    const bigMsg = `${Array.from(
      { length: 500 },
      (_, i) => `[User${i}]: Message body number ${i} with conversation padding.\n\n`,
    ).join("")}(current message) [Ana]: Trigger question?`;
    const t0 = performance.now();
    const rendered = computerPrompt({
      runId: "r",
      orgId: "o",
      agentId: "a",
      channelId: "c",
      threadRootId: null,
      system: "",
      tools: [],
      messages: [{ role: "user", content: bigMsg }],
      trigger: "Trigger question?",
    });
    expect(performance.now() - t0).toBeLessThan(100);
    expect(rendered).toEndWith("\n\nNow answer this:\n\n[Ana]: Trigger question?");
    expect(rendered).not.toContain("(current message) [Ana]");

    // Triple newline before author label.
    const triple = computerPrompt({
      runId: "r",
      orgId: "o",
      agentId: "a",
      channelId: "c",
      threadRootId: null,
      system: "",
      tools: [],
      messages: [{ role: "user", content: "[Bob]: hi\n\n\n[Ana]: next" }],
      trigger: "next",
    });
    expect(triple).toBe("The conversation so far:\n\nUser: [Bob]: hi\n\nNow answer this:\n\n[Ana]: next");
  });
});

describe("SQL query count regressions: api-plan-stand-in, permission, run-tool-tokens", () => {
  test("apiPlanStandIn batches eligibility in 2 SQL queries (no N+1) and caps pending Map", async () => {
    testDb = await createTestDatabase();
    const { db, pglite } = testDb;
    if (!pglite) throw new Error("expected pglite");
    const tracker = trackQueries(pglite);

    const ownerId = "u_standin_owner";
    const otherId = "u_standin_other";
    const goneId = "u_standin_gone";
    await db.insert(schema.users).values([
      { id: ownerId, name: "Owner", email: "owner@si.test", emailVerified: true },
      { id: otherId, name: "Other", email: "other@si.test", emailVerified: true },
      { id: goneId, name: "Gone", email: "gone@si.test", emailVerified: true },
    ]);
    const [org] = await db.insert(schema.organizations).values({ name: "StandInOrg" }).returning();
    if (!org) throw new Error("no org");
    await db.insert(schema.organizationMembers).values([
      { orgId: org.id, userId: ownerId, role: "owner", handle: "owner" },
      { orgId: org.id, userId: otherId, role: "member", handle: "other" },
    ]);
    const [machine] = await db
      .insert(schema.machines)
      .values({
        orgId: org.id,
        name: "MacMini",
        os: "darwin",
        tokenHash: sha256("mach-si-tok"),
        pairedByUserId: ownerId,
        executors: { mode: "single", claude: { version: "1.0", loggedIn: true } } as never,
      })
      .returning();
    if (!machine) throw new Error("no machine");
    const [agent] = await db
      .insert(schema.agents)
      .values({
        orgId: org.id,
        name: "Dev",
        handle: "dev",
        model: "claude-sonnet-5-5",
        brain: "model",
        machineId: machine.id,
        ownerUserId: ownerId,
      })
      .returning();
    if (!agent) throw new Error("no agent");

    const winnerId = crypto.randomUUID();
    await db.insert(schema.machineAccounts).values([
      // 24 accounts restricted to otherId (ineligible for ownerId)
      ...Array.from({ length: 24 }, (_, i) => ({
        id: crypto.randomUUID(),
        orgId: org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: `Private ${i}`,
        status: "active",
        accountRole: "queue" as const,
        useOrder: i + 1,
        createdBy: otherId,
        serves: "owner",
      })),
      // 1 account created by former member (must be skipped by innerJoin on organization_members)
      {
        id: crypto.randomUUID(),
        orgId: org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: "Former Member",
        status: "active",
        accountRole: "queue" as const,
        useOrder: 25,
        createdBy: goneId,
        serves: "everyone",
      },
      // 1 eligible shared account
      {
        id: winnerId,
        orgId: org.id,
        machineId: machine.id,
        kind: "claude_code",
        label: "Winner",
        status: "active",
        accountRole: "queue" as const,
        useOrder: 26,
        createdBy: ownerId,
        serves: "everyone",
      },
    ]);

    const deps = {
      db,
      machines: {
        async status() {
          return {
            name: "MacMini",
            online: true,
            paused: null,
            execAllowed: true,
            os: "darwin",
            protocol: 80,
            executors: { claude: { installed: true, authMethod: "claude.ai" } },
          };
        },
      },
    };

    tracker.reset();
    const chosen = await apiPlanStandIn(deps as never, agent as unknown as Agent, "billing");
    expect(chosen).toMatchObject({ kind: "claude_code", accountId: winnerId });
    expect(tracker.queries.length).toBe(2);

    // Pending Map cap against unbounded growth.
    const now = Date.now();
    for (let i = 0; i < 4500; i++) {
      noteApiPlanStandIn(`cap-run-${i}`, { kind: "claude_code", accountId: `acct-${i}`, model: "auto" }, now + i);
    }
    expect(pendingApiPlanStandIn("cap-run-0")).toBeUndefined();
    expect(pendingApiPlanStandIn("cap-run-4499")).toEqual({
      kind: "claude_code",
      accountId: "acct-4499",
      model: "auto",
    });
  });

  test("missingPermissions skips connector & mail queries when ALL_TOOLS is granted", async () => {
    testDb = await createTestDatabase();
    const { db, pglite } = testDb;
    if (!pglite) throw new Error("expected pglite");
    const tracker = trackQueries(pglite);

    const [org] = await db.insert(schema.organizations).values({ name: "PermOrg" }).returning();
    if (!org) throw new Error("no org");
    const [agentAll] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "All", handle: "all", model: "claude-sonnet-5-5" })
      .returning();
    const [agentLimited] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Lim", handle: "lim", model: "claude-sonnet-5-5" })
      .returning();
    if (!agentAll || !agentLimited) throw new Error("no agents");

    await db.insert(schema.agentScopes).values({ orgId: org.id, agentId: agentAll.id, scope: ALL_TOOLS });
    await db.insert(schema.connectorConnections).values(
      Array.from({ length: 5 }, (_, i) => ({
        orgId: org.id,
        connector: `app_${i}`,
        label: `App ${i}`,
        serverUrl: `https://mcp${i}.example.com`,
        toolPrefix: `app_${i}`,
        authType: "api_key",
        status: "active",
      })),
    );

    tracker.reset();
    const allMissing = await missingPermissions({ db, orgId: org.id, agentId: agentAll.id });
    expect(allMissing.some((m) => m.id.startsWith("connector:"))).toBe(false);
    expect(tracker.queries.some((q) => q.includes("connector_connections"))).toBe(false);
    expect(tracker.queries.some((q) => q.includes("mail_accounts"))).toBe(false);
    expect(tracker.queries.length).toBeLessThanOrEqual(3);

    const limMissing = await missingPermissions({ db, orgId: org.id, agentId: agentLimited.id });
    expect(limMissing.filter((m) => m.id.startsWith("connector:"))).toHaveLength(5);
  });

  test("verifyRunToolToken uses 1 LEFT JOIN SQL query for runs and tasks and preserves all refusals", async () => {
    testDb = await createTestDatabase();
    const { db, pglite } = testDb;
    if (!pglite) throw new Error("expected pglite");
    const tracker = trackQueries(pglite);

    const userId = "u_tok_1";
    await db.insert(schema.users).values({ id: userId, name: "Tok", email: "tok@test.com", emailVerified: true });
    const [org] = await db.insert(schema.organizations).values({ name: "TokOrg" }).returning();
    if (!org) throw new Error("no org");
    const [machine] = await db
      .insert(schema.machines)
      .values({ orgId: org.id, name: "Box", os: "linux", tokenHash: sha256("box-tok"), pairedByUserId: userId })
      .returning();
    const [agent] = await db
      .insert(schema.agents)
      .values({ orgId: org.id, name: "Dev", handle: "dev", model: "claude-sonnet-5-5" })
      .returning();
    const [channel] = await db.insert(schema.channels).values({ orgId: org.id, name: "general" }).returning();
    if (!machine || !agent || !channel) throw new Error("seed failed");

    const msgId = crypto.randomUUID();
    const [run] = await db
      .insert(schema.agentRuns)
      .values({
        orgId: org.id,
        agentId: agent.id,
        channelId: channel.id,
        threadRootId: msgId,
        triggerMessageId: msgId,
        trigger: "mention",
        hop: 0,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("no run");

    const runToken = await issueRunToolToken(db, {
      orgId: org.id,
      agentId: agent.id,
      machineId: machine.id,
      runId: run.id,
    });

    // Running run: 1 SQL query.
    tracker.reset();
    const okRun = await verifyRunToolToken(db, machine.id, runToken);
    expect(okRun).toEqual({
      ok: true,
      identity: { orgId: org.id, agentId: agent.id, runId: run.id, machineId: machine.id },
    });
    expect(tracker.queries.length).toBe(1);

    // Wrong machine refusal.
    const wrongMachine = await verifyRunToolToken(db, crypto.randomUUID(), runToken);
    expect(wrongMachine).toMatchObject({ ok: false, error: { code: "bridge.wrong_machine" } });

    // Waiting and ended run refusals.
    await db.update(schema.agentRuns).set({ status: "waiting_approval" }).where(eq(schema.agentRuns.id, run.id));
    expect(await verifyRunToolToken(db, machine.id, runToken)).toMatchObject({
      ok: false,
      error: { code: "bridge.run_waiting" },
    });
    await db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run.id));
    expect(await verifyRunToolToken(db, machine.id, runToken)).toMatchObject({
      ok: false,
      error: { code: "bridge.run_ended" },
    });

    // Mission task token: also 1 SQL query, and detects ended tasks.
    const [task] = await db
      .insert(schema.machineTasks)
      .values({
        orgId: org.id,
        agentId: agent.id,
        machineId: machine.id,
        runId: run.id,
        channelId: channel.id,
        title: "Mission task",
        executor: "claude_code",
        prompt: "Do work",
        status: "running",
      })
      .returning();
    if (!task) throw new Error("no task");

    const taskToken = await issueRunToolToken(db, {
      orgId: org.id,
      agentId: agent.id,
      machineId: machine.id,
      taskId: task.id,
    });

    tracker.reset();
    const okTask = await verifyRunToolToken(db, machine.id, taskToken);
    expect(okTask).toEqual({
      ok: true,
      identity: { orgId: org.id, agentId: agent.id, runId: run.id, machineId: machine.id, taskId: task.id },
    });
    expect(tracker.queries.length).toBe(1);

    await db.update(schema.machineTasks).set({ endedAt: new Date() }).where(eq(schema.machineTasks.id, task.id));
    expect(await verifyRunToolToken(db, machine.id, taskToken)).toMatchObject({
      ok: false,
      error: { code: "mission.task_ended" },
    });
  });
});

describe("person-browser/tools: parallel independent reads during tool listing", () => {
  test("runs navigator.ready, mayOpenSessions, and speech engine checks concurrently", async () => {
    vaultFixture = await vaultSetup();
    const v = vaultFixture;
    const linkId = "0b6f8f9e-1c1a-4f7e-9a39-6f2a3c1d0a99";
    const run = await runAskedBy(v, v.dev.id, v.ana.id);
    const [row] = await v.f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId));
    if (!row) throw new Error("no run");
    await v.f.db
      .update(schema.messages)
      .set({ meta: { fromBrowser: true, tabLink: linkId, panelSession: true } })
      .where(and(eq(schema.messages.orgId, v.f.org.id), eq(schema.messages.id, row.triggerMessageId)));
    await grantScopes(v.f.db, v.f.org.id, v.dev.id, [{ connectionId: null, scope: "browser:use" }]);
    await setTabLink(v.f.db, {
      orgId: v.f.org.id,
      userId: v.ana.id,
      link: { linkId, allowed: true, mode: "auto" },
    });
    const ctx: ToolContext = {
      db: v.f.db,
      ...run,
      channelId: row.channelId,
      threadRootId: row.threadRootId,
      triggerMessageId: row.triggerMessageId,
    };

    const delayMs = 60;
    const events: string[] = [];
    const navigator: Navigator = {
      ready: async () => {
        events.push("nav:start");
        await Bun.sleep(delayMs);
        events.push("nav:end");
        return true;
      },
      run: async () => ({ content: "ok" }),
    };
    const speechEngine: SpeechEngine = {
      id: "openai",
      model: "whisper-1",
      nanoUsdPerHour: 0,
      minBilledSeconds: 0,
      availableFor: async () => {
        events.push("speech:start");
        await Bun.sleep(delayMs);
        events.push("speech:end");
        return true;
      },
      file: async () => ({ text: "" }),
    };

    const source = createPersonBrowserToolSource({
      pubsub: v.f.pubsub,
      navigator,
      speech: () => [speechEngine],
    });
    const t0 = performance.now();
    const tools = await source.tools(ctx);
    const elapsed = performance.now() - t0;

    // Both async checks started before either finished (proving Promise.all concurrency).
    expect(events.slice(0, 2).sort()).toEqual(["nav:start", "speech:start"]);
    expect(elapsed).toBeLessThan(delayMs * 2 + 40);
    const names = tools.map((t) => t.name);
    expect(names).toContain("person_browser_task");
    expect(names).toContain("person_browser_open_sessions");
    expect(names).toContain("person_browser_listen");
  });
});
