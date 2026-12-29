import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import type { ModelMessage } from "@dougbot/providers";
import {
  archivePortalCard,
  createChannel,
  createContextToolSource,
  createFileArtifact,
  createIssue,
  createToolGateway,
  createVideoAudioBankToolSource,
  createVideoTemplateToolSource,
  enableCaches,
  insertContextItem,
  insertMessage,
  openTaskConversation,
  PRESENT_VIDEO_TEMPLATES_TOOL,
  SEARCH_AUDIO_BANK_TOOL,
  type ToolContext,
  updateAgent,
  updateIssue,
} from "../src";
import { isTeamWorkAttachment, teamWorkScope } from "../src/portal-attachments";
import { withListingMemo } from "../src/tools/listing-memo";
import { addMember, type Fixture, setup } from "./fixtures";

/** Records every SQL string dispatched through the PGlite client of `db`. */
function spyQueries(db: unknown) {
  const queries: string[] = [];
  const client = (db as { $client?: { query?: (...args: unknown[]) => unknown } }).$client;
  if (!client || typeof client.query !== "function") throw new Error("missing PGlite $client.query");
  const orig = client.query.bind(client);
  client.query = ((text: unknown, ...rest: unknown[]) => {
    queries.push(String(text));
    return orig(text, ...rest);
  }) as typeof client.query;
  return {
    queries,
    reset() {
      queries.length = 0;
    },
    restore() {
      client.query = orig;
    },
  };
}

let f: Fixture | undefined;
let restoreSpy: (() => void) | undefined;

afterEach(async () => {
  restoreSpy?.();
  restoreSpy = undefined;
  enableCaches(false);
  const current = f;
  f = undefined;
  await current?.close();
});

describe("teamWorkScope single-pass SQL, single-flight dedup, and consistency", () => {
  test("collects all team-work file and conversation sources in one query with single-pass CTEs and respects privacy", async () => {
    const fx = await setup();
    f = fx;
    const person = { type: "person", userId: fx.owner.id } as const;
    const [planList] = await fx.db
      .insert(schema.portalLists)
      .values({ orgId: fx.org.id, client: "aurora", name: "Semana 1", kind: "plan" })
      .returning();
    const [financeList] = await fx.db
      .insert(schema.portalLists)
      .values({ orgId: fx.org.id, client: "aurora", name: "Financeiro", kind: "finance" })
      .returning();

    const makeArtifact = async (name: string) =>
      (
        await createFileArtifact(fx.artifactDeps, person, fx.org.id, {
          title: name,
          name,
          bytes: new TextEncoder().encode(name),
          contentType: "text/plain",
          channelId: fx.general.id,
        })
      ).id;

    const cardFile = crypto.randomUUID();
    const financeCardFile = crypto.randomUUID();
    const archivedCardFile = crypto.randomUUID();
    const archivedFinanceFile = crypto.randomUUID();
    const openIssueFile = await makeArtifact("open-issue.txt");
    const syncedPortalFile = crypto.randomUUID();
    const restrictedIssueFile = await makeArtifact("restricted-issue.txt");
    const privateChanIssueFile = await makeArtifact("private-chan-issue.txt");
    const reviewCover = crypto.randomUUID();
    const versionArtifact = crypto.randomUUID();
    const versionSource = crypto.randomUUID();
    const versionPage = crypto.randomUUID();
    const noteAttachment = crypto.randomUUID();

    await f.db.insert(schema.portalCards).values([
      {
        orgId: f.org.id,
        client: "aurora",
        title: "Normal",
        list: planList?.id ?? null,
        files: [
          { id: cardFile, name: "card.mp4" },
          { id: "not-a-uuid", name: "ignored.txt" },
        ],
      },
      {
        orgId: f.org.id,
        client: "aurora",
        title: "Fatura",
        list: financeList?.id ?? null,
        files: [{ id: financeCardFile, name: "fatura.pdf" }],
      },
    ]);

    await f.db.insert(schema.portalCardArchives).values([
      {
        orgId: f.org.id,
        cardId: "arch-ok",
        client: "aurora",
        title: "Archived normal",
        files: [{ id: archivedCardFile, name: "arch.mp4" }],
        snapshot: { finance: false },
      },
      {
        orgId: f.org.id,
        cardId: "arch-fin",
        client: "aurora",
        title: "Archived finance",
        files: [{ id: archivedFinanceFile, name: "arch-fin.pdf" }],
        snapshot: { finance: true },
      },
    ]);

    const openTask = await createIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, {
      title: "Open task",
      channelId: f.general.id,
    });
    await updateIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, openTask.id, { addFiles: [openIssueFile] });
    const openConv = await openTaskConversation(f.db, person, f.org.id, openTask.id);
    await f.db
      .update(schema.issues)
      .set({
        source: {
          type: "portal",
          cardId: "c-1",
          synced: { card: { files: [{ id: syncedPortalFile, name: "synced.mp4" }] } },
        },
      })
      .where(eq(schema.issues.id, openTask.id));

    const restrictedTask = await createIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, {
      title: "Restricted",
      audience: { mode: "people", userIds: [f.owner.id] },
    });
    await updateIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, restrictedTask.id, {
      addFiles: [restrictedIssueFile],
    });
    const restrictedConv = await openTaskConversation(f.db, person, f.org.id, restrictedTask.id);

    const privateChan = await createChannel(f.db, f.owner.id, f.org.id, { name: "privado", visibility: "private" });
    const privateChanTask = await createIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, {
      title: "Private channel task",
      channelId: privateChan.id,
    });
    await updateIssue({ db: f.db, pubsub: f.pubsub }, person, f.org.id, privateChanTask.id, {
      addFiles: [privateChanIssueFile],
    });
    const privateChanConv = await openTaskConversation(f.db, person, f.org.id, privateChanTask.id);

    const [review] = await f.db
      .insert(schema.videoReviews)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        title: "Review 1",
        post: { cover: reviewCover },
      })
      .returning();
    if (!review) throw new Error("review missing");
    await f.db.insert(schema.videoReviewVersions).values({
      orgId: f.org.id,
      reviewId: review.id,
      version: 1,
      artifactId: versionArtifact,
      sourceArtifactId: versionSource,
      pages: [{ artifactId: versionPage }],
    });
    await f.db.insert(schema.videoReviewNotes).values({
      orgId: f.org.id,
      reviewId: review.id,
      version: 1,
      body: "adjust color",
      attachments: [
        { type: "file", artifactId: noteAttachment, name: "ref.png", media: "image" },
        { type: "link", url: "https://example.com", label: "ref" },
      ],
    });

    const spy = spyQueries(f.db);
    restoreSpy = spy.restore;

    const scope = await teamWorkScope(f.db, f.org.id);

    // Exactly 1 SQL query per call (down from 2), scanning each table at most once.
    expect(spy.queries).toHaveLength(1);
    const sqlText = spy.queries[0] ?? "";
    expect(sqlText.match(/from\s+"issues"/gi)).toHaveLength(1);
    expect(sqlText.match(/join\s+"video_review_versions"/gi)).toHaveLength(1);
    expect(sqlText.match(/from\s+"video_reviews"/gi)).toHaveLength(1);
    expect(sqlText.match(/join\s+"video_review_notes"/gi)).toHaveLength(1);

    const expectedFiles = [
      cardFile,
      archivedCardFile,
      openIssueFile,
      syncedPortalFile,
      reviewCover,
      versionArtifact,
      versionSource,
      versionPage,
      noteAttachment,
    ];
    for (const id of expectedFiles) expect(scope.files.has(id), id).toBe(true);
    for (const hidden of [financeCardFile, archivedFinanceFile, restrictedIssueFile, privateChanIssueFile]) {
      expect(scope.files.has(hidden), hidden).toBe(false);
    }
    expect(scope.conversations.has(openConv.channelId)).toBe(true);
    expect(scope.conversations.has(restrictedConv.channelId)).toBe(false);
    expect(scope.conversations.has(privateChanConv.channelId)).toBe(false);

    // isTeamWorkAttachment matches the exact same semantics.
    for (const id of expectedFiles) {
      expect(await isTeamWorkAttachment(f.db, f.org.id, id, null), id).toBe(true);
    }
    expect(await isTeamWorkAttachment(f.db, f.org.id, crypto.randomUUID(), openConv.channelId)).toBe(true);
    expect(await isTeamWorkAttachment(f.db, f.org.id, financeCardFile, null)).toBe(false);
    expect(await isTeamWorkAttachment(f.db, f.org.id, restrictedIssueFile, restrictedConv.channelId)).toBe(false);
  });

  test("coalesces concurrent teamWorkScope calls via single-flight and remains immediately consistent on writes", async () => {
    f = await setup();
    const spy = spyQueries(f.db);
    restoreSpy = spy.restore;

    // Concurrent Home + Drive loads share 1 single DB query.
    const [a, b] = await Promise.all([teamWorkScope(f.db, f.org.id), teamWorkScope(f.db, f.org.id)]);
    expect(spy.queries).toHaveLength(1);
    expect(a.files.size).toBe(0);
    expect(b.files.size).toBe(0);

    // Writing a new portal card is immediately visible on the next call (no stale TTL).
    const addedCardFile = crypto.randomUUID();
    await f.db.insert(schema.portalCards).values({
      orgId: f.org.id,
      client: "aurora",
      title: "Fresh",
      files: [{ id: addedCardFile, name: "fresh.mp4" }],
    });
    const afterCard = await teamWorkScope(f.db, f.org.id);
    expect(afterCard.files.has(addedCardFile)).toBe(true);

    // With caches enabled, empty `issues` and `portalCardArchives` are skipped, and writes invalidate immediately.
    enableCaches(true);
    // Warm up empty orgResource flags.
    await teamWorkScope(f.db, f.org.id);
    spy.reset();
    await teamWorkScope(f.db, f.org.id);
    expect(spy.queries).toHaveLength(1);
    expect(spy.queries[0]).not.toContain('"issues"');
    expect(spy.queries[0]).not.toContain('"portal_card_archives"');

    // Archiving a card and creating a task immediately invalidate their orgResources flags.
    const archivedFile = crypto.randomUUID();
    await archivePortalCard(f.db, f.org.id, {
      id: "c-arch",
      client: "aurora",
      title: "Archived",
      type: "reel",
      state: "todo",
      caption: "",
      date: null,
      editor: null,
      owner: null,
      note: "",
      files: [{ id: archivedFile, name: "archived.mp4" }],
      produceOn: null,
      list: null,
      order: 0,
      description: "",
      labels: [],
      members: [],
      checklist: [],
      comments: [],
      item: null,
      task: null,
      done: false,
      material: false,
      finance: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const taskArtifact = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "task-file.txt",
      name: "task-file.txt",
      bytes: new TextEncoder().encode("task"),
      contentType: "text/plain",
      channelId: f.general.id,
    });
    const taskFile = taskArtifact.id;
    const task = await createIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "New task",
    });
    await updateIssue({ db: f.db, pubsub: f.pubsub }, { type: "person", userId: f.owner.id }, f.org.id, task.id, {
      addFiles: [taskFile],
    });

    const afterWrites = await teamWorkScope(f.db, f.org.id);
    expect(afterWrites.files.has(archivedFile)).toBe(true);
    expect(afterWrites.files.has(taskFile)).toBe(true);
  });
});

describe("video-templates and video-audio-bank tool source caching and memoization", () => {
  test("caches editsVideo and mixesSound across 10 calls and skips unrelated tool invocations", async () => {
    f = await setup();
    // Seed an unrelated skill so `hasOrgResource("skills")` is true (the hot path where the 2-table JOIN used to repeat).
    const [otherSkill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "redacao",
        name: "redacao",
        description: "desc",
        body: "body",
        source: "custom",
      } as never)
      .returning();
    if (!otherSkill) throw new Error("skill missing");
    await f.db
      .insert(schema.agentSkills)
      .values({ orgId: f.org.id, agentId: f.agent.id, skillId: otherSkill.id, enabled: true });

    const trig = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "oi",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: trig.id,
        triggerMessageId: trig.id,
        trigger: "mention",
        hop: 1,
        status: "running",
      })
      .returning();
    if (!run) throw new Error("run missing");

    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: f.general.id,
      threadRootId: trig.id,
      triggerMessageId: trig.id,
    };

    const tmplSource = createVideoTemplateToolSource(f.artifactDeps);
    const audioSource = createVideoAudioBankToolSource({});
    const spy = spyQueries(f.db);
    restoreSpy = spy.restore;

    // 1. With caches ON, 10 calls of both tool sources execute only 3 queries total (1 agents + 1 skills + 1 sound-skill check).
    enableCaches(true);
    spy.reset();
    for (let i = 0; i < 10; i++) {
      const [tmpls, audio] = await Promise.all([tmplSource.tools(ctx), audioSource.tools(ctx)]);
      expect(tmpls.map((t) => t.name)).toEqual([PRESENT_VIDEO_TEMPLATES_TOOL]);
      expect(tmpls[0]?.upFront).toBeUndefined();
      expect(audio).toEqual([]);
    }
    expect(spy.queries).toHaveLength(3);

    // 2. Updating the agent invalidates `caches.agents` so `sony` is picked up immediately.
    await f.db.update(schema.agents).set({ houseTemplate: "sony" }).where(eq(schema.agents.id, f.agent.id));
    await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { role: "Editor" });
    spy.reset();
    const [sonyTmpls, sonyAudio] = await Promise.all([tmplSource.tools(ctx), audioSource.tools(ctx)]);
    expect(sonyTmpls[0]?.upFront).toBe(true);
    expect(sonyAudio.map((t) => t.name)).toEqual([SEARCH_AUDIO_BANK_TOOL]);
    // Second call hits cache with 0 queries!
    spy.reset();
    await Promise.all([tmplSource.tools(ctx), audioSource.tools(ctx)]);
    expect(spy.queries).toHaveLength(0);

    // 3. With caches OFF, `withListingMemo` still deduplicates `agents` and `mixesSound` across sources in one listing.
    enableCaches(false);
    await f.db.update(schema.agents).set({ houseTemplate: null }).where(eq(schema.agents.id, f.agent.id));
    const [soundSkill] = await f.db
      .insert(schema.skills)
      .values({
        orgId: f.org.id,
        slug: "som-do-video",
        name: "som-do-video",
        description: "sound",
        body: "body",
        source: "custom",
      } as never)
      .returning();
    if (!soundSkill) throw new Error("sound skill missing");
    await f.db
      .insert(schema.agentSkills)
      .values({ orgId: f.org.id, agentId: f.agent.id, skillId: soundSkill.id, enabled: true });

    spy.reset();
    const memoResults = await withListingMemo(() =>
      Promise.all([tmplSource.tools(ctx), audioSource.tools(ctx), tmplSource.tools(ctx), audioSource.tools(ctx)]),
    );
    expect(memoResults[1].map((t) => t.name)).toEqual([SEARCH_AUDIO_BANK_TOOL]);
    expect(memoResults[3].map((t) => t.name)).toEqual([SEARCH_AUDIO_BANK_TOOL]);
    // Only 1 `agents` query + 1 `agent_skills ⋈ skills` query across all 4 source calls!
    expect(spy.queries).toHaveLength(2);

    // 4. Exact-name lookup for an unrelated tool skips both sources completely (0 queries), while typos still fall back.
    const pingSource = {
      name: "ping",
      tools: async () => [
        {
          name: "ping_tool",
          description: "ping",
          scope: "",
          inputSchema: { type: "object" as const, properties: {} },
          execute: async () => ({ content: "pong" }),
        },
      ],
    };
    const gw = createToolGateway({ sources: [pingSource, tmplSource, audioSource] });
    spy.reset();
    const res = await gw.invoke(ctx, { toolUseId: "tu_ping", name: "ping_tool", input: {} });
    expect(res.type).toBe("result");
    expect(spy.queries.filter((q) => q.includes('"agent_skills"'))).toHaveLength(0);

    // Exact lookup for `search_audio_bank` still resolves and runs.
    const audioRes = await gw.invoke(ctx, { toolUseId: "tu_audio", name: SEARCH_AUDIO_BANK_TOOL, input: {} });
    expect(audioRes.type).toBe("result");
    if (audioRes.type === "result") expect(audioRes.output.isError).toBeFalsy();
  });
});

describe("expand avoids agent_runs transcript de-TOASTing on UUID lookups and checks current run first", () => {
  test("skips transcript scans on memory/message UUIDs, checks current run by PK, and falls back for session and UUID tool_use ids", async () => {
    const fx = await setup({ contextTools: true });
    f = fx;
    const bigPayload = "X".repeat(200_000);
    const uuidToolId = crypto.randomUUID();

    const makeRun = async (idx: number, session: string, toolId: string, bodyText = bigPayload) => {
      const msg = await insertMessage(fx.db, {
        orgId: fx.org.id,
        channelId: fx.general.id,
        author: { type: "person", userId: fx.owner.id },
        body: `message body ${idx}: ${"detail ".repeat(60)}`,
      });
      const messages: ModelMessage[] = [
        { role: "user", content: `turn ${idx}` },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: toolId, name: "read_log", input: { idx } }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: toolId, content: bodyText }],
        },
      ];
      const [run] = await fx.db
        .insert(schema.agentRuns)
        .values({
          orgId: fx.org.id,
          agentId: fx.agent.id,
          channelId: fx.general.id,
          threadRootId: msg.id,
          triggerMessageId: msg.id,
          trigger: "mention",
          hop: 1,
          status: "done",
          brainSessionId: session,
          transcript: { messages },
        })
        .returning();
      if (!run) throw new Error("run missing");
      return { run, msg };
    };

    // Seed 10 runs in session-1 with 200 KB transcripts each (~2 MB total) + 1 run in another session.
    const first = await makeRun(0, "session-1", "toolu_old_0", `OLD_PAYLOAD_0_${bigPayload.slice(0, 100)}`);
    await makeRun(1, "session-1", uuidToolId, "UUID_TOOL_PAYLOAD");
    for (let i = 2; i < 9; i++) {
      await makeRun(i, "session-1", `toolu_mid_${i}`);
    }
    const latest = await makeRun(9, "session-1", "toolu_current", "CURRENT_TOOL_PAYLOAD");
    const otherSession = await makeRun(10, "session-2", "toolu_other", "OTHER_SESSION_SECRET");

    const memory = await insertContextItem(f.db, {
      orgId: f.org.id,
      kind: "fact",
      scopeType: "agent",
      scopeId: f.agent.id,
      agentId: f.agent.id,
      channelIds: [f.general.id],
      title: "Release checklist",
      content: "Always check migrations before deploy.",
      evidence: [],
      createdByKind: "agent",
      createdById: f.agent.id,
    });

    // Private channel + private message the agent must not read.
    const bob = await addMember(f.db, f.org.id, "member", "Bob");
    const privateChan = await createChannel(f.db, bob.id, f.org.id, { name: "segredo", visibility: "private" });
    const privateMsg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: privateChan.id,
      author: { type: "person", userId: bob.id },
      body: "top secret message",
    });

    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: latest.run.id,
      channelId: f.general.id,
      threadRootId: latest.msg.id,
      triggerMessageId: latest.msg.id,
    };
    const expandTool = (await createContextToolSource(f.context).tools(ctx)).find((t) => t.name === "expand");
    if (!expandTool) throw new Error("expand tool missing");

    const spy = spyQueries(f.db);
    restoreSpy = spy.restore;

    // 1. expand(memoryUuid): 0 transcript `@>` JSONB scans!
    spy.reset();
    const memOut = await expandTool.execute({ item_id: memory.id }, ctx);
    expect(memOut.isError).toBeFalsy();
    expect(memOut.content).toContain("Always check migrations before deploy.");
    expect(spy.queries.filter((q) => q.includes("transcript") && q.includes("@>"))).toHaveLength(0);

    // 2. expand(messageUuid): 0 transcript `@>` JSONB scans!
    spy.reset();
    const msgOut = await expandTool.execute({ item_id: first.msg.id }, ctx);
    expect(msgOut.isError).toBeFalsy();
    expect(msgOut.content).toContain("message body 0:");
    expect(spy.queries.filter((q) => q.includes("transcript") && q.includes("@>"))).toHaveLength(0);

    // 3. expand(privateMessageUuid): refused without leaking or scanning transcripts.
    spy.reset();
    const privOut = await expandTool.execute({ item_id: privateMsg.id }, ctx);
    expect(privOut).toEqual({ content: "Not found.", isError: true });
    expect(spy.queries.filter((q) => q.includes("transcript") && q.includes("@>"))).toHaveLength(0);

    // 4. expand(toolu_current): 1-row PK lookup on `ctx.runId` (never scans prior session runs!).
    spy.reset();
    const curOut = await expandTool.execute({ item_id: "toolu_current" }, ctx);
    expect(curOut.isError).toBeFalsy();
    expect(curOut.content).toBe('Tool call read_log {"idx":9}\n\nResult:\nCURRENT_TOOL_PAYLOAD');
    const runQueries = spy.queries.filter((q) => q.includes('"agent_runs"'));
    expect(runQueries).toHaveLength(1);
    expect(runQueries[0]?.split(/where/i)[1]).not.toContain("brain_session_id");

    // 5. expand(toolu_old_0): finds cut call from earlier run in same session, never leaks other session.
    const oldOut = await expandTool.execute({ item_id: "toolu_old_0" }, ctx);
    expect(oldOut.isError).toBeFalsy();
    expect(oldOut.content).toContain("OLD_PAYLOAD_0_");
    expect(await expandTool.execute({ item_id: "toolu_other" }, ctx)).toEqual({ content: "Not found.", isError: true });
    // And vice versa: otherSession cannot read session-1's tool calls.
    const otherCtx: ToolContext = { ...ctx, runId: otherSession.run.id };
    expect(await expandTool.execute({ item_id: "toolu_old_0" }, otherCtx)).toEqual({
      content: "Not found.",
      isError: true,
    });

    // 6. expand(uuidToolId): falls back to transcript lookup when UUID matches neither memory nor message.
    const uuidToolOut = await expandTool.execute({ item_id: uuidToolId }, ctx);
    expect(uuidToolOut.isError).toBeFalsy();
    expect(uuidToolOut.content).toBe('Tool call read_log {"idx":1}\n\nResult:\nUUID_TOOL_PAYLOAD');
  });
});
