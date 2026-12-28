import { afterEach, describe, expect, test } from "bun:test";
import { and, countQueries, eq, isNull, schema } from "@dougbot/db";
import { replyTextSkip } from "../src/agent-media";
import {
  insertAnchored,
  joinInstructions,
  mergeInstructions,
  REWORDED,
  type TextVersion,
} from "../src/agent-twins-merge";
import { matchOrigins, readEvidence } from "../src/answer-origins";
import { taskEffort } from "../src/brains/task-effort";
import { overruledHere, triageSnapshot } from "../src/catch-up-triage";
import { connectorEmail } from "../src/connector-email";
import { x } from "../src/connectors/native/x";
import { similarity } from "../src/context/items";
import { getDataFoundation } from "../src/data-foundation";
import { isWrittenText } from "../src/live-voice-reply";
import { createMacToolSource, MAC_TOOLS } from "../src/mac-tools";
import { answersOfRun, runOfMessage } from "../src/message-answer";
import { insertMessage } from "../src/messages";
import { readCsv } from "../src/office/csv";
import { addRunStep } from "../src/runs";
import { SANDBOX_SCOPE } from "../src/sandbox";
import { grantScopes } from "../src/tools/scopes";
import type { ToolContext } from "../src/tools/types";
import { humanizeWhatsAppText } from "../src/whatsapp/humanize";
import { writtenOnly } from "../src/whatsapp/voice-notes";
import { pagesBySlug, wikiPageRunVisibleSql } from "../src/wiki-links";
import { addMember, type Fixture, setup } from "./fixtures";
import { pairMachine } from "./machine-fixtures";

let f: Fixture;
afterEach(async () => {
  const open = f;
  f = undefined as unknown as Fixture;
  await open?.close();
});

// ── 1. ReDoS linear-time & parity tests ──────────────────────────────────────

describe("ReDoS guards preserve parity and stay linear on adversarial input", () => {
  test("office/csv.ts PLAIN_NUMBER handles long digit-prefix text linearly and keeps numeric parsing parity", () => {
    const t0 = performance.now();
    const bad = `${"1".repeat(25_000)}x`;
    const parsed = readCsv(`a,${bad},42,-3.5,12.,0.25,1e5,01234\n`, "test.csv");
    expect(performance.now() - t0).toBeLessThan(200);
    const vals = parsed.sheets[0]?.cells.map((c) => c.v);
    expect(vals).toEqual(["a", bad, 42, -3.5, 12, 0.25, 100000, "01234"]);
  });

  test("agent-media.ts TABLE_RULE avoids newline/space backtracking and detects Markdown tables", () => {
    expect(replyTextSkip("| Col A | Col B |\n| --- | :---: |\n| 1 | 2 |")).toBe("dense");
    expect(replyTextSkip("A | B\r\n--- | ---\r\n1 | 2")).toBe("dense");
    expect(replyTextSkip("Tudo certo por aqui!")).toBeNull();

    const nearCap = `a${"\n ".repeat(299)}b`;
    const t0 = performance.now();
    expect(replyTextSkip(nearCap)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(50);

    const trailingSpaces = `---|---${" ".repeat(580)}x`;
    const t1 = performance.now();
    expect(replyTextSkip(trailingSpaces)).toBeNull();
    expect(performance.now() - t1).toBeLessThan(50);
  });

  test("whatsapp/voice-notes.ts writtenOnly stays linear on long non-email and newline inputs", () => {
    expect(writtenOnly("Manda para ana@acme.com.br por favor")).toBe(true);
    expect(writtenOnly("Veja em https://example.com")).toBe(true);
    expect(writtenOnly("Itens:\n- primeiro\n- segundo")).toBe(true);
    expect(writtenOnly("1. passo um")).toBe(true);
    expect(writtenOnly("Use `bun test`")).toBe(true);
    expect(writtenOnly("Tudo pronto, te aviso mais tarde!")).toBe(false);

    const t0 = performance.now();
    expect(writtenOnly("a".repeat(25_000))).toBe(false);
    expect(writtenOnly(`${"a".repeat(20_000)}@${"b".repeat(20_000)}`)).toBe(false);
    expect(writtenOnly(`a${"\n ".repeat(5_000)}`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("live-voice-reply.ts TABLE_RULE stays linear on long space runs and detects table rules", () => {
    expect(isWrittenText("A | B\n| --- | --- |\n1 | 2")).toBe(true);
    expect(isWrittenText("A | B\n--- | ---\n1 | 2")).toBe(true);
    expect(isWrittenText("Pronto, já enviei!")).toBe(false);

    const t0 = performance.now();
    expect(isWrittenText(`${" ".repeat(20_000)}x`)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("whatsapp/humanize.ts CLOSER and START stay linear on adversarial newlines and spaces", () => {
    expect(humanizeWhatsAppText("Tudo confirmado.\n\nEspero que isso ajude!")).toBe("Tudo confirmado.");
    expect(humanizeWhatsAppText("Tudo confirmado! Fique à vontade para perguntar.")).toBe("Tudo confirmado!");
    expect(humanizeWhatsAppText("Tudo confirmado.\nNo fim das contas, deu certo.")).toBe(
      "Tudo confirmado.\nDeu certo.",
    );
    expect(humanizeWhatsAppText("Resumo.\nEspero que isso ajude amanhã!")).toBe(
      "Resumo.\nEspero que isso ajude amanhã!",
    );

    const t0 = performance.now();
    const badNewlines = `Resumo:${"\n ".repeat(4_000)}fim`;
    expect(humanizeWhatsAppText(badNewlines)).toBe(badNewlines);
    const badTail = `Ok.\nEspero que isso ajude${" ".repeat(15_000)}\nfim`;
    expect(humanizeWhatsAppText(badTail)).toBe(badTail);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("brains/task-effort.ts steps regex stays linear on 8KB newline-space prompt", () => {
    expect(taskEffort("claude_code", false, { message: "1. um\n2. dois\n3. tres" })).toEqual({
      effort: "high",
      reason: "multi-step request",
    });
    expect(taskEffort("claude_code", false, { message: "1. um\n2. dois" })).toEqual({
      effort: "medium",
      reason: "plan default",
    });

    const t0 = performance.now();
    expect(taskEffort("claude_code", false, { message: "\n ".repeat(4_000) })).toEqual({
      effort: "medium",
      reason: "plan default",
    });
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("connector-email.ts splitAddresses matches reference split on all edge cases and stays linear", () => {
    const conn = { connector: "gmail", label: "Gmail", toolPrefix: "gmail", account: "me@acme.com" };
    const refSplit = (s: string) =>
      s
        .split(/(?<=@[^\s,;]+)\s*[,;]\s*/)
        .map((x) => x.trim())
        .filter(Boolean);

    const cases = [
      "ana@acme.com, bob@acme.com",
      "Silva, Ana <ana@acme.com>, Souza, Bob <bob@acme.com>; carol@acme.com",
      "ana@acme.com , ; bob@acme.com",
      "ana@acme.com,,bob@acme.com",
      "ana@acme.com;bob@acme.com",
      "ana@acme.com foo, bob@acme.com",
    ];
    for (const raw of cases) {
      const read = connectorEmail(
        { tool: "gmail_send_email", params: { to: raw, subject: "Oi", body: "Texto" } },
        conn,
      );
      const expected = refSplit(raw);
      if (expected.every((a) => /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+/.test(a))) {
        expect(read?.to).toEqual(expected);
      } else {
        expect(read).toBeNull();
      }
    }

    const t0 = performance.now();
    const longNoSplit = `${"a".repeat(20_000)}, b@c.com`;
    expect(
      connectorEmail({ tool: "gmail_send_email", params: { to: longNoSplit, subject: "S", body: "B" } }, conn)?.to,
    ).toEqual([longNoSplit]);
    const manyCommas = `${"a,".repeat(10_000)}b@c.com`;
    expect(
      connectorEmail({ tool: "gmail_send_email", params: { to: manyCommas, subject: "S", body: "B" } }, conn)?.to,
    ).toEqual([manyCommas]);
    expect(performance.now() - t0).toBeLessThan(100);
  });
});

// ── 2. agent-twins-merge.ts exact parity fuzz ────────────────────────────────

describe("agent-twins-merge.ts optimized merge/join matches naive reference exactly", () => {
  const keyOf = (l: string) => l.trim();
  function refJoin(versions: TextVersion[]): string {
    const [newest, ...rest] = [...versions].sort((a, b) => b.at - a.at);
    if (!newest) return "";
    const out = newest.text.split("\n");
    for (const v of rest) {
      const lines = v.text.split("\n");
      lines.forEach((line, i) => {
        const key = keyOf(line);
        if (!key) return;
        if (out.some((l) => keyOf(l) === key)) return;
        if (out.some((l) => keyOf(l) !== "" && similarity(l, line) >= REWORDED)) return;
        insertAnchored(out, lines, i, line);
      });
    }
    return out.join("\n");
  }
  function refMerge(base: string, versions: TextVersion[]): string {
    const changed = versions.filter((v) => v.text !== base);
    if (changed.length === 0) return base;
    const distinct = [...new Set(changed.map((v) => v.text))];
    if (distinct.length === 1) return distinct[0] as string;
    const [newest, ...rest] = [...changed].sort((a, b) => b.at - a.at);
    if (!newest) return base;
    const baseLines = base.split("\n");
    const inBase = new Set(baseLines.map(keyOf));
    const out = newest.text.split("\n");
    for (const v of rest) {
      const lines = v.text.split("\n");
      const own = new Set(lines.map(keyOf));
      for (const line of baseLines) {
        const key = keyOf(line);
        if (!key || own.has(key)) continue;
        const at = out.findIndex((l) => keyOf(l) === key);
        if (at >= 0) out.splice(at, 1);
      }
      lines.forEach((line, i) => {
        const key = keyOf(line);
        if (!key || inBase.has(key) || out.some((l) => keyOf(l) === key)) return;
        insertAnchored(out, lines, i, line);
      });
    }
    return out.join("\n");
  }

  test("100 randomized multi-copy documents with blanks, duplicates, punctuation and rewording match 100%", () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pool = [
      "",
      "---",
      "***",
      "- Rule alpha bravo charlie delta",
      "- Rule alpha bravo charlie echo",
      "- Check invoice status before deploy",
      "- Always verify invoice status before deploy",
      "- Notify channel after release",
      "- Keep backup encrypted in vault",
      "- Escalate billing ticket to ops",
      "- Review audit trail weekly",
      "- Use short clear replies in chat",
      "  - Check invoice status before deploy  ",
    ];
    const makeText = (len: number) =>
      Array.from({ length: len }, () => pool[Math.floor(rand() * pool.length)] ?? "").join("\n");

    for (let trial = 0; trial < 100; trial++) {
      const base = makeText(8 + Math.floor(rand() * 8));
      const versions: TextVersion[] = Array.from({ length: 3 }, (_, i) => ({
        text: makeText(6 + Math.floor(rand() * 10)),
        at: 1000 + Math.floor(rand() * 100) - i,
      }));
      expect(joinInstructions(versions)).toBe(refJoin(versions));
      expect(mergeInstructions(base, versions)).toBe(refMerge(base, versions));
    }
  });
});

// ── 3. DB-backed regression tests ────────────────────────────────────────────

describe("SQL projections, partition bounds, anti-joins and batching preserve exact semantics", () => {
  test("wikiPageRunVisibleSql and pagesBySlug return identical visibility for open, restricted, and agent-limited pages", async () => {
    f = await setup();
    const member = await addMember(f.db, f.org.id, "member", "Bob");
    const base = {
      orgId: f.org.id,
      createdByType: "person" as const,
      createdById: f.owner.id,
      updatedByType: "person" as const,
      updatedById: f.owner.id,
    };
    await f.db.insert(schema.wikiPages).values([
      { ...base, slug: "open-doc", aliases: ["old-open"], title: "Open", body: "public", restricted: false },
      {
        ...base,
        slug: "owner-only",
        aliases: [],
        title: "Secret",
        body: "secret",
        restricted: true,
        audienceUserIds: [f.owner.id],
      },
      {
        ...base,
        slug: "agent-only",
        aliases: [],
        title: "Agent",
        body: "agent",
        restricted: false,
        agentsLimited: true,
        audienceAgentIds: [f.agent.id],
      },
      {
        ...base,
        slug: "other-agent-only",
        aliases: [],
        title: "OtherAgent",
        body: "other",
        restricted: false,
        agentsLimited: true,
        audienceAgentIds: [crypto.randomUUID()],
      },
    ]);

    const visible = await f.db
      .select({ slug: schema.wikiPages.slug })
      .from(schema.wikiPages)
      .where(
        and(
          eq(schema.wikiPages.orgId, f.org.id),
          isNull(schema.wikiPages.deletedAt),
          wikiPageRunVisibleSql({ agentId: f.agent.id, personId: member.id, channelId: f.general.id }),
        ),
      );
    expect(visible.map((r) => r.slug).sort()).toEqual(["agent-only", "open-doc"]);

    const resolved = await pagesBySlug(f.db, f.org.id, ["open-doc", "old-open", "missing"]);
    expect(resolved.get("open-doc")?.title).toBe("Open");
    expect(resolved.get("old-open")?.slug).toBe("open-doc");
    expect(resolved.has("missing")).toBe(false);
  });

  test("answer-origins readEvidence projects single-pass lateral data and preserves multi-page docs and bounded web_fetch", async () => {
    f = await setup();
    const docId = Bun.randomUUIDv7();
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev confira",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 0,
      })
      .returning();
    if (!run) throw new Error("no run");

    await addRunStep(f.db, run, "tool_call", {
      toolUseId: "c_doc",
      name: "read_artifact",
      builtIn: true,
      input: { artifact_id: docId },
    });
    await addRunStep(f.db, run, "tool_result", {
      toolUseId: "c_doc",
      name: "read_artifact",
      builtIn: true,
      content: `"Relatorio" (file, version 2 of 2)\n${"a".repeat(20_000)}\fMargem final 37%`,
    });
    await addRunStep(f.db, run, "tool_call", { toolUseId: "c_web", name: "web_fetch", builtIn: true, input: {} });
    await addRunStep(f.db, run, "tool_result", {
      toolUseId: "c_web",
      name: "web_fetch",
      builtIn: true,
      content: `Preco R$ 89,90.${" ".repeat(40_000)}`,
      evidenceChars: 40_000,
      data: { url: "https://shop.test/item" },
    });
    await addRunStep(f.db, run, "tool_call", { toolUseId: "c_err", name: "web_fetch", builtIn: true, input: {} });
    await addRunStep(f.db, run, "tool_result", {
      toolUseId: "c_err",
      name: "web_fetch",
      builtIn: true,
      isError: true,
      content: "Error 99%",
      data: { url: "https://shop.test/err" },
    });

    const ev = await readEvidence(f.db, { id: run.id, orgId: f.org.id });
    const claims = matchOrigins("Margem 37%, preco R$ 89,90, erro 99%.", ev);
    expect(claims).toEqual([
      { text: "37%", origin: { kind: "document", id: docId, version: 2, page: 2 } },
      { text: "R$ 89,90", origin: { kind: "web", url: "https://shop.test/item" } },
    ]);
  });

  test("answersOfRun with run.createdAt returns the run's replies and runOfMessage returns createdAt", async () => {
    f = await setup();
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev oi",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        trigger: "mention",
        hop: 0,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("no run");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "Resposta direta.",
    });

    const found = await runOfMessage(f.db, f.org.id, f.agent.id, ask.id);
    expect(found?.id).toBe(run.id);
    expect(found?.createdAt).toBeInstanceOf(Date);
    const replies = await answersOfRun(f.db, f.org.id, run.id, found?.createdAt);
    expect(replies.map((r) => r.body)).toEqual(["Resposta direta."]);
  });

  test("catch-up-triage triageSnapshot handles askIds, agent activity UUID/non-UUID, and overruledHere matches", async () => {
    f = await setup();
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@dev status?",
    });
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: ask.id,
      author: { type: "person", userId: f.owner.id },
      body: "Já resolvi",
    });
    const [issue] = await f.db
      .insert(schema.issues)
      .values({
        orgId: f.org.id,
        number: 1,
        title: "Deploy fix",
        status: "done",
        createdByType: "person",
        createdById: f.owner.id,
      })
      .returning();
    if (!issue) throw new Error("no issue");
    await f.db.insert(schema.issueActivity).values({
      orgId: f.org.id,
      issueId: issue.id,
      kind: "event",
      text: "",
      event: "status_changed",
      authorType: "agent",
      authorId: f.agent.id,
    });
    const now = Date.now();
    const [prior] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        trigger: "mention",
        hop: 0,
        status: "done",
        finishedAt: new Date(now - 60_000),
        transcript: { catchUpTriage: { outcome: "closed", overruledAt: new Date(now - 30_000).toISOString() } },
      })
      .returning();
    if (!prior) throw new Error("no run");

    const snap = await triageSnapshot(
      f.db,
      {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        replyInThread: false,
        pendingMessageIds: [],
        issueId: issue.id,
      },
      { createdAt: ask.createdAt },
      f.agent.name,
      ask.createdAt.getTime(),
    );
    expect(snap.askers).toHaveLength(1);
    expect(snap.posts.find((p) => p.id === reply.id)?.under).toBe("a1");
    expect(snap.task?.status).toBe("done");
    expect(snap.participants.some((p) => p.kind === "agent" && p.id === f.agent.id)).toBe(true);

    const nextMsgId = crypto.randomUUID();
    const over = await overruledHere(
      f.db,
      {
        id: crypto.randomUUID(),
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: nextMsgId,
        triggerMessageId: nextMsgId,
        replyInThread: false,
      },
      now,
    );
    expect(over).toBe(true);
  });

  test("data-foundation single-pass CTE counts audit_log, team_incidents and ai_incidents accurately", async () => {
    f = await setup();
    const before = await getDataFoundation(f.db, f.owner.id, f.org.id);
    const beforeAudit = Number(before.items.find((i) => i.protocol === "auditTrail")?.facts.audit ?? 0);
    await f.db.insert(schema.auditLog).values([
      { orgId: f.org.id, actorType: "agent", action: "tool.call", targetType: "tool", details: { data: true } },
      { orgId: f.org.id, actorType: "agent", action: "tool.call", targetType: "tool", details: {} },
      { orgId: f.org.id, actorType: "agent", action: "guardrails.dlp_detected", targetType: "tool", details: {} },
      { orgId: f.org.id, actorType: "agent", action: "data_catalog.masked", targetType: "tool", details: {} },
      { orgId: f.org.id, actorType: "agent", action: "guardrail.prompt_injection", targetType: "tool", details: {} },
      {
        orgId: f.org.id,
        actorType: "agent",
        action: "tool.refused",
        targetType: "tool",
        details: { refusal: "guardrail_domain" },
      },
    ]);
    await f.db.insert(schema.teamIncidents).values([
      {
        orgId: f.org.id,
        targetAgentId: f.agent.id,
        channelId: f.general.id,
        kind: "failed",
        detail: "open",
        status: "reported",
      },
      {
        orgId: f.org.id,
        targetAgentId: f.agent.id,
        channelId: f.general.id,
        kind: "failed",
        detail: "closed",
        status: "resolved",
      },
    ]);
    const report = await getDataFoundation(f.db, f.owner.id, f.org.id);
    const byProto = new Map(report.items.map((i) => [i.protocol, i.facts]));
    expect(byProto.get("auditTrail")).toEqual({ audit: beforeAudit + 6 });
    expect(byProto.get("lineage")).toEqual({ toolCalls: 2, traced: 1 });
    expect(byProto.get("lgpd")?.detections).toBe(1);
    expect(byProto.get("masking")?.maskedAnswers).toBe(1);
    expect(byProto.get("cybersecurity")).toMatchObject({ promptInjections: 1, refusals: 1 });
    expect(byProto.get("observability")).toMatchObject({ incidents: 2, open: 1 });
  });

  test("mac-tools batches membership and grant checks across many Macs into constant SQL queries", async () => {
    f = await setup({ machines: true });
    const member = await addMember(f.db, f.org.id, "member", "Carol");
    const ask = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: member.id },
      body: "@dev abre o Finder",
    });
    const macIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const m = await pairMachine({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
        name: `Mac ${i}`,
        os: "darwin",
      });
      await f.db
        .update(schema.machines)
        .set({ os: "darwin", kind: "connected", audienceMode: "owner", online: true, lastSeenAt: new Date() })
        .where(eq(schema.machines.id, m.machineId));
      macIds.push(m.machineId);
    }
    // Grant one-time access to only the last Mac.
    await f.db.insert(schema.deviceAccessRequests).values({
      orgId: f.org.id,
      machineId: macIds[5] as string,
      requesterUserId: member.id,
      agentId: f.agent.id,
      reason: "Check Finder",
      status: "once",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await grantScopes(f.db, f.org.id, f.agent.id, [{ connectionId: null, scope: SANDBOX_SCOPE }]);
    const source = createMacToolSource({
      db: f.db,
      machines: {
        hub: {
          status: async () => null,
          call: async () => ({}) as never,
        },
      },
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: ask.id,
        triggerMessageId: ask.id,
        trigger: "mention",
        hop: 0,
      })
      .returning();
    if (!run) throw new Error("no run");
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: ask.id,
      triggerMessageId: ask.id,
    };
    const counted = await countQueries(() => source.tools(ctx));
    expect(counted.result.map((t) => t.name)).toEqual([...MAC_TOOLS]);
    // Constant query count (scopes + workspaceDevices + requester + 1 membership + 1 batched grants), not O(N Macs).
    expect(counted.queries).toBeLessThanOrEqual(10);
  });

  test("X create_post uploads multiple pictures concurrently and preserves media_ids order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const http = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/2/media/upload") {
        const form = init?.body as FormData;
        const blob = form.get("media") as File;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Reverse finish order to prove Promise.all preserves input ordering.
        const idx = Number(blob.name.replace(/\D/g, "")) || 1;
        await Bun.sleep((5 - idx) * 15);
        inFlight--;
        return Response.json({ data: { id: `media_${idx}` } });
      }
      if (url.pathname === "/2/tweets") {
        return Response.json({ data: { id: "tweet_1", echo: JSON.parse(String(init?.body)) } });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    let postedBody: unknown;
    const wrappedHttp = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/2/tweets") postedBody = JSON.parse(String(init?.body));
      return http(input, init);
    }) as typeof fetch;

    const createPost = x.tools.create_post;
    if (!createPost) throw new Error("missing create_post");
    const out = await createPost.run({ text: "Quatro fotos!", media: ["f1", "f2", "f3", "f4"] }, {
      http: wrappedHttp,
      secret: { accessToken: "tok" },
      connection: { accountId: "1", accountLabel: "@acme" },
      file: async (id: string) => ({
        name: `${id}.png`,
        contentType: "image/png",
        bytes: new Uint8Array([137, 80, 78, 71]),
      }),
    } as never);
    expect(out.isError).toBeUndefined();
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(postedBody).toEqual({
      text: "Quatro fotos!",
      media: { media_ids: ["media_1", "media_2", "media_3", "media_4"] },
    });
  });
});
