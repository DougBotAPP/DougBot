import { afterEach, describe, expect, test } from "bun:test";
import { userTopic } from "@dougbot/adapters";
import { eq, rowsOf, schema, sql, type Transaction } from "@dougbot/db";
import {
  addAgentsToLiveRoom,
  agentCallInstructions,
  callInstructions,
  channelLiveRoom,
  clearAgentSessionStage,
  clearLiveCallStageState,
  clearRoomStage,
  createLiveCallStageToolSource,
  endLiveRoom,
  endLiveSession,
  joinLiveRoom,
  type LiveDocs,
  type LiveVoiceDeps,
  liveCallStageChanged,
  type MachineCaller,
  maybeAutoShareCallScreen,
  openDm,
  removeAgentFromLiveRoom,
  SHARE_CALL_SCREEN_TOOL,
  SHOW_CALL_FILE_TOOL,
  saveLiveVoiceKey,
  setLiveCallScreen,
  setLiveCallStage,
  setRoomAgentScreen,
  startLiveSession,
} from "../src";
import { isCore, isStableTool } from "../src/tools/directory";
import type { ToolContext } from "../src/tools/types";
import { type Fixture, setup } from "./fixtures";
import { liveDocsFor, makeLiveFile } from "./live-fixtures";

async function waitUntil(done: () => Promise<boolean>, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function waitForWriter(tx: Transaction) {
  await waitUntil(
    async () => {
      const [row] = rowsOf<{ blocked: boolean }>(
        await tx.execute(sql`
              select exists(select from pg_locks where not granted
                and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked`),
      );
      return row?.blocked === true;
    },
    "overlapping writes to the call",
    10_000,
  );
}

/**
 * Live voice call stage intelligence (Fase 2): conditional tools (`share_call_screen`, `show_call_file`), hybrid
 * auto-share with manual opt-out, live-file presence hook with stage linger, and real-time voice awareness.
 */

const KEY = "sk-proj-test-live-voice-stage-1234";

let f: Fixture;
let openDocs: LiveDocs[] = [];

afterEach(async () => {
  clearLiveCallStageState();
  for (const docs of openDocs) await docs.stop();
  openDocs = [];
  await f?.close();
  f = undefined as unknown as Fixture;
});

function fakeOpenAi() {
  const bodies: Record<string, unknown>[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/models/gpt-live-1")) return Response.json({ id: "gpt-live-1" });
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    bodies.push(body);
    return Response.json(
      {
        session: { id: `sess_${bodies.length}`, audio: { output: { voice: "marin" } } },
        transport: { sdp: "v=0 answer" },
      },
      { status: 201 },
    );
  }) as unknown as typeof fetch;
  return { fetch: fetchFn, bodies };
}

function voiceDeps(f0: Fixture, overrides: Partial<LiveVoiceDeps> & { fetch?: typeof fetch } = {}): LiveVoiceDeps {
  return {
    db: f0.db,
    pubsub: f0.pubsub,
    keyWrapper: f0.keyWrapper,
    keyWrappers: [f0.keyWrapper],
    openSideband: null,
    fetch: overrides.fetch ?? fakeOpenAi().fetch,
    ...overrides,
  };
}

function toolCtx(f0: Fixture, channelId: string, triggerMessageId = Bun.randomUUIDv7()): ToolContext {
  return {
    db: f0.db,
    orgId: f0.org.id,
    agentId: f0.agent.id,
    runId: Bun.randomUUIDv7(),
    channelId,
    threadRootId: triggerMessageId,
    triggerMessageId,
  };
}

describe("live call stage tools, auto-share, live-file presence linger, and voice awareness", () => {
  test("share_call_screen and show_call_file are core tools offered only during an active call and enforce desktop/file checks", async () => {
    f = await setup();
    const d = voiceDeps(f);
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, KEY);

    // Offline / unavailable machine hub for testing refusal on share_call_screen(on: true).
    let desktopOnline = false;
    const fakeHub = {
      status: async () =>
        desktopOnline
          ? { online: true, os: "linux", desktopUse: { available: true }, access: { tools: { desktop: true } } }
          : null,
      call: async () => ({}),
    } as unknown as MachineCaller;

    const source = createLiveCallStageToolSource({ liveVoice: d, hub: fakeHub });
    const ctx = toolCtx(f, f.general.id);

    // Outside any active call: zero tools listed.
    expect(await source.tools(ctx)).toEqual([]);

    // Start a live room with the agent: both tools appear and are classified as core tools.
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [f.agent.id] });
    const listed = await source.tools(ctx);
    expect(listed.map((t) => t.name)).toEqual([SHARE_CALL_SCREEN_TOOL, SHOW_CALL_FILE_TOOL]);
    for (const t of listed) {
      expect(isCore(t)).toBe(true);
      expect(isStableTool(t)).toBe(false);
    }

    const shareTool = listed.find((t) => t.name === SHARE_CALL_SCREEN_TOOL);
    const fileTool = listed.find((t) => t.name === SHOW_CALL_FILE_TOOL);
    if (!shareTool || !fileTool) throw new Error("missing call stage tools");

    // Without an available desktop computer, share_call_screen(on: true) refuses honestly.
    const refused = await shareTool.execute({ on: true }, ctx);
    expect(refused.isError).toBe(true);
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([]);

    // Without hub check (or with desktop available): turning screen on/off succeeds.
    const openSource = createLiveCallStageToolSource({ liveVoice: d });
    const [openShare] = await openSource.tools(ctx);
    if (!openShare) throw new Error("missing open share tool");
    const turnedOn = await openShare.execute({ on: true }, ctx);
    expect(turnedOn.isError).toBeUndefined();
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([f.agent.id]);
    const turnedOff = await openShare.execute({ on: false }, ctx);
    expect(turnedOff.isError).toBeUndefined();
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([]);

    // show_call_file accepts live files and refuses non-live or trashed files.
    const sheet = await makeLiveFile(f, "spreadsheet", { title: "Planilha de versões" });
    const shown = await fileTool.execute({ file_id: sheet.id }, ctx);
    expect(shown.isError).toBeUndefined();
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork).toEqual({
      agentId: f.agent.id,
      fileId: sheet.id,
      kind: "spreadsheet",
    });

    // Non-live artifact is refused and hints at share_call_screen.
    const [report] = await f.db
      .insert(schema.artifacts)
      .values({
        orgId: f.org.id,
        kind: "html",
        title: "Relatório HTML",
        createdByType: "person",
        createdById: f.owner.id,
        updatedByType: "person",
        updatedById: f.owner.id,
      })
      .returning();
    if (!report) throw new Error("no report");
    const wrongKind = await fileTool.execute({ file_id: report.id }, ctx);
    expect(wrongKind.isError).toBe(true);
    expect(wrongKind.content).toContain(SHARE_CALL_SCREEN_TOOL);

    // Clearing the stage with null removes it.
    const cleared = await fileTool.execute({ file_id: null }, ctx);
    expect(cleared.isError).toBeUndefined();
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork).toBeNull();

    // Trashed live file is refused.
    await f.db.update(schema.artifacts).set({ deletedAt: new Date() }).where(eq(schema.artifacts.id, sheet.id));
    const trashed = await fileTool.execute({ file_id: sheet.id }, ctx);
    expect(trashed.isError).toBe(true);

    desktopOnline = true;
    await endLiveRoom(d, f.owner.id, f.org.id, room.id);
    expect(await source.tools(ctx)).toEqual([]);
  });

  test("hybrid auto-share triggers only for call-originated work and respects manual opt-out until explicit re-enable", async () => {
    f = await setup();
    const d = voiceDeps(f);
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, KEY);
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [f.agent.id] });

    // Regular chat message (not via: "call"): does NOT auto-share.
    const [chatMsg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "abre o site",
        meta: {},
      })
      .returning();
    if (!chatMsg) throw new Error("no chat msg");
    expect(
      await maybeAutoShareCallScreen(d, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: chatMsg.id,
      }),
    ).toEqual({ shared: false });

    // Call-originated message (meta.via === "call"): auto-shares screen.
    const [callMsg] = await f.db
      .insert(schema.messages)
      .values({
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "person",
        authorUserId: f.owner.id,
        body: "mostra o painel",
        meta: { via: "call", liveRoomId: room.id },
      })
      .returning();
    if (!callMsg) throw new Error("no call msg");

    // When requireBrowserOnDesktop is true and agent has no desktop browser, skips auto-share.
    expect(
      await maybeAutoShareCallScreen(d, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: callMsg.id,
        requireBrowserOnDesktop: true,
      }),
    ).toEqual({ shared: false });

    // Direct desktop_do (requireBrowserOnDesktop omitted): auto-shares screen!
    expect(
      await maybeAutoShareCallScreen(d, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: callMsg.id,
      }),
    ).toEqual({ shared: true });
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([f.agent.id]);

    // Participant manually turns screen OFF: sets opt-out so auto-share stays off.
    await setRoomAgentScreen(d, f.owner.id, f.org.id, room.id, f.agent.id, false);
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([]);
    expect(
      await maybeAutoShareCallScreen(d, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        triggerMessageId: callMsg.id,
      }),
    ).toEqual({ shared: false });
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([]);

    // Explicit agent share_call_screen(on: true) clears opt-out and turns screen back on.
    const res = await setLiveCallScreen(d, {
      orgId: f.org.id,
      agentId: f.agent.id,
      on: true,
      source: "agent",
    });
    expect(res.updated).toBe(1);
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.screenAgentIds).toEqual([f.agent.id]);

    await endLiveRoom(d, f.owner.id, f.org.id, room.id);
  });

  test("live-file presence puts edited file on the call stage, lingers after edit, and never clobbers a newer file", async () => {
    f = await setup();
    const d = voiceDeps(f, { stageLingerMs: 90 });
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, KEY);
    const events: Record<string, unknown>[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e as Record<string, unknown>));

    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [f.agent.id] });
    const docs = liveDocsFor(f, "rep-stage", {
      // Presence ends explicitly here. Do not let the independent idle timeout close the second file.
      timing: { agentLingerMs: 30_000 },
      onAgentPresence: (event) => liveCallStageChanged(d, event),
    });
    openDocs.push(docs);

    const sheet = await makeLiveFile(f, "spreadsheet", { title: "Planilha Play" });
    const slides = await makeLiveFile(f, "slides", { title: "Deck da release" });
    const runId = Bun.randomUUIDv7();

    // Agent enters spreadsheet -> stage updates immediately.
    await docs.setAgentPresence(f.org.id, sheet.id, { agentId: f.agent.id, runId }, { mode: "editing" });
    await waitUntil(
      async () => (await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork?.fileId === sheet.id,
      "sheet staged",
    );

    // Agent leaves spreadsheet -> stays on stage during linger window, then clears.
    await docs.setAgentPresence(f.org.id, sheet.id, { agentId: f.agent.id, runId }, null);
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork?.fileId).toBe(sheet.id);
    await waitUntil(
      async () => (await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork === null,
      "stage cleared after linger",
    );

    // If agent switches to a second file while first file lingers, the newer file stays on stage.
    await docs.setAgentPresence(f.org.id, sheet.id, { agentId: f.agent.id, runId }, { mode: "editing" });
    await waitUntil(
      async () => (await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork?.fileId === sheet.id,
      "sheet restaged",
    );
    await docs.setAgentPresence(f.org.id, sheet.id, { agentId: f.agent.id, runId }, null);
    await docs.setAgentPresence(f.org.id, slides.id, { agentId: f.agent.id, runId }, { mode: "editing" });
    await waitUntil(
      async () => (await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork?.fileId === slides.id,
      "slides staged",
    );
    await new Promise((r) => setTimeout(r, 130));
    expect((await channelLiveRoom(d, f.owner.id, f.org.id, f.general.id))?.stageWork).toEqual({
      agentId: f.agent.id,
      fileId: slides.id,
      kind: "slides",
    });

    await endLiveRoom(d, f.owner.id, f.org.id, room.id);
  });

  test("leaving two live files in either order expires the file still on stage", async () => {
    f = await setup();
    const d = voiceDeps(f, { stageLingerMs: 40 });
    const { id: orgId } = f.org;
    const { id: agentId } = f.agent;
    await saveLiveVoiceKey(d, f.owner.id, orgId, KEY);
    const room = await joinLiveRoom(d, f.owner.id, orgId, f.general.id, { agentIds: [agentId] });
    const files = [
      { fileId: (await makeLiveFile(f, "spreadsheet")).id, kind: "spreadsheet" },
      { fileId: (await makeLiveFile(f, "slides")).id, kind: "slides" },
    ] as const;
    for (const work of files) {
      expect(await setLiveCallStage(d, { orgId, agentId, work })).toEqual({ updated: 1 });
      for (const file of files) await liveCallStageChanged(d, { orgId, agentId, ...file, present: false });
      await waitUntil(
        async () => (await channelLiveRoom(d, f.owner.id, orgId, f.general.id))?.stageWork === null,
        `expiry of ${work.kind}`,
      );
    }
    await endLiveRoom(d, f.owner.id, orgId, room.id);
  });

  // Only PostgreSQL has independent connections. Let the clear read the old stage, then make
  // sure its UPDATE is waiting on the replacement before committing the change.
  for (const scope of ["room", "session"] as const) {
    for (const by of ["expiry", "participant"] as const) {
      test.skipIf(!process.env.TEST_DATABASE_URL)(
        `stale ${scope} clear by ${by} preserves either replacement`,
        async () => {
          f = await setup();
          const d = voiceDeps(f);
          const { id: orgId } = f.org;
          const { id: agentId } = f.agent;
          const userId = f.owner.id;
          await saveLiveVoiceKey(d, userId, orgId, KEY);
          const call =
            scope === "room"
              ? await joinLiveRoom(d, userId, orgId, f.general.id, { agentIds: [agentId] })
              : await startLiveSession(d, userId, orgId, {
                  kind: "agent",
                  sdp: "v=0",
                  agentId,
                  channelId: (await openDm(f.db, userId, orgId, { agentId })).id,
                });
          const callId = call.id;
          if (!callId) throw new Error("no active call");
          const table = scope === "room" ? schema.liveVoiceRooms : schema.liveVoiceSessions;
          const target = { orgId, agentId, ...(scope === "room" ? { roomId: callId } : { sessionId: callId }) };
          const sheet = { fileId: (await makeLiveFile(f, "spreadsheet")).id, kind: "spreadsheet" } as const;
          const slides = { fileId: (await makeLiveFile(f, "slides")).id, kind: "slides" } as const;
          for (const [first, next] of [
            [sheet, slides],
            [slides, sheet],
          ] as const) {
            expect(await setLiveCallStage(d, { ...target, work: first })).toEqual({ updated: 1 });
            const events: unknown[] = [];
            const off = f.pubsub.subscribe(userTopic(orgId, userId), (event) => {
              if (event.type === "live.stage") events.push(event);
            });
            const { pending } = await f.db.transaction(async (tx) => {
              await tx
                .update(table)
                .set({ stageFileId: next.fileId, stageKind: next.kind })
                .where(eq(table.id, callId));
              const pending =
                by === "expiry"
                  ? setLiveCallStage(d, { ...target, work: null, onlyFileId: first.fileId })
                  : scope === "room"
                    ? clearRoomStage(d, userId, orgId, callId)
                    : clearAgentSessionStage(d, userId, orgId, callId);
              await waitForWriter(tx);
              return { pending };
            });
            const result = await pending;
            off();
            const [current] = await f.db
              .select({ fileId: table.stageFileId, kind: table.stageKind })
              .from(table)
              .where(eq(table.id, callId));
            expect(current).toEqual(next);
            expect(events).toHaveLength(0);
            if (by === "expiry") expect(result).toEqual({ updated: 0 });
            else if (scope === "room") expect(result).toMatchObject({ stageWork: { agentId, ...next } });
            expect(await setLiveCallStage(d, { ...target, work: null, onlyFileId: next.fileId })).toEqual({
              updated: 1,
            });
          }
          if (scope === "room") await endLiveRoom(d, userId, orgId, callId);
          else await endLiveSession(d, userId, orgId, callId);
        },
      );
    }
  }

  test.skipIf(!process.env.TEST_DATABASE_URL)(
    "reopening the same file survives an expiry already writing to the database",
    async () => {
      f = await setup();
      const d = voiceDeps(f, { stageLingerMs: 1 });
      const { id: orgId } = f.org;
      const { id: agentId } = f.agent;
      const userId = f.owner.id;
      await saveLiveVoiceKey(d, userId, orgId, KEY);
      const room = await joinLiveRoom(d, userId, orgId, f.general.id, { agentIds: [agentId] });
      const table = schema.liveVoiceRooms;
      for (const kind of ["spreadsheet", "slides"] as const) {
        const fileId = (await makeLiveFile(f, kind)).id;
        const event = { orgId, agentId, fileId, kind };
        await liveCallStageChanged(d, { ...event, present: true });
        const { pending } = await f.db.transaction(async (tx) => {
          await tx.select({ id: table.id }).from(table).where(eq(table.id, room.id)).for("update");
          await liveCallStageChanged(d, { ...event, present: false });
          await waitForWriter(tx);
          const pending = liveCallStageChanged(d, { ...event, present: true });
          // Give a stale read a chance to finish. A correct reopen can wait for the lock.
          await Promise.race([pending, Bun.sleep(100)]);
          return { pending };
        });
        await pending;
        const [row] = await f.db.select().from(table).where(eq(table.id, room.id)).for("update");
        expect(row).toMatchObject({ stageFileId: fileId, stageAgentId: agentId, stageKind: kind });
      }
      await endLiveRoom(d, userId, orgId, room.id);
    },
  );

  // Revoking one agent must respect another presenter's work, including on the very same file.
  test.skipIf(!process.env.TEST_DATABASE_URL)(
    "overlapping stage, screen and membership updates keep each agent's own changes",
    async () => {
      f = await setup();
      const d = voiceDeps(f);
      const { id: orgId } = f.org;
      const { id: agentId } = f.agent;
      const userId = f.owner.id;
      await saveLiveVoiceKey(d, userId, orgId, KEY);
      const [other] = await f.db
        .insert(schema.agents)
        .values({ orgId, handle: "lia", name: "Lia", model: f.agent.model })
        .returning();
      if (!other) throw new Error("no second agent");
      const table = schema.liveVoiceRooms;
      const room = await joinLiveRoom(d, userId, orgId, f.general.id, { agentIds: [agentId, other.id] });
      const target = { orgId, agentId, roomId: room.id };
      const sheet = { fileId: (await makeLiveFile(f, "spreadsheet")).id, kind: "spreadsheet" } as const;
      const change = async <T>(set: Partial<typeof table.$inferInsert>, action: () => Promise<T>) => {
        const { pending } = await f.db.transaction(async (tx) => {
          await tx.update(table).set(set).where(eq(table.id, room.id));
          const pending = action();
          await waitForWriter(tx);
          return { pending };
        });
        return pending;
      };
      const current = async () => {
        const [row] = await f.db.select().from(table).where(eq(table.id, room.id));
        if (!row) throw new Error("missing room");
        return row;
      };
      expect(await change({ screenAgentIds: [other.id] }, () => setLiveCallScreen(d, { ...target, on: true }))).toEqual(
        { updated: 1 },
      );
      expect((await current()).screenAgentIds).toEqual([other.id, agentId]);
      for (const by of ["expiry", "participant", "removal"]) {
        expect(await setLiveCallStage(d, { ...target, work: sheet })).toEqual({ updated: 1 });
        await change<unknown>({ stageAgentId: other.id }, () =>
          by === "expiry"
            ? setLiveCallStage(d, { ...target, work: null, onlyFileId: sheet.fileId })
            : by === "participant"
              ? clearRoomStage(d, userId, orgId, room.id)
              : removeAgentFromLiveRoom(d, userId, orgId, room.id, agentId),
        );
        expect(await current()).toMatchObject({
          stageAgentId: other.id,
          stageFileId: sheet.fileId,
          stageKind: sheet.kind,
        });
      }
      expect(await current()).toMatchObject({ agentIds: [other.id], screenAgentIds: [other.id] });
      await addAgentsToLiveRoom(d, userId, orgId, room.id, { agentIds: [agentId] });
      for (const feature of ["stage", "screen"]) {
        expect(
          await change({ agentIds: [other.id] }, () =>
            feature === "stage"
              ? setLiveCallStage(d, { ...target, work: sheet })
              : setLiveCallScreen(d, { ...target, on: true }),
          ),
        ).toEqual({ updated: 0 });
        expect(await current()).toMatchObject({
          agentIds: [other.id],
          screenAgentIds: [other.id],
          stageAgentId: other.id,
        });
        await addAgentsToLiveRoom(d, userId, orgId, room.id, { agentIds: [agentId] });
      }
      // A concurrent departure must survive a different agent joining or leaving.
      await removeAgentFromLiveRoom(d, userId, orgId, room.id, agentId);
      await change({ agentIds: [], screenAgentIds: [], stageAgentId: null, stageFileId: null, stageKind: null }, () =>
        addAgentsToLiveRoom(d, userId, orgId, room.id, { agentIds: [agentId] }),
      );
      expect((await current()).agentIds).toEqual([agentId]);
      await change({ agentIds: [agentId, other.id] }, () =>
        removeAgentFromLiveRoom(d, userId, orgId, room.id, agentId),
      );
      expect((await current()).agentIds).toEqual([other.id]);
      await endLiveRoom(d, userId, orgId, room.id);
    },
  );

  test("real-time voice awareness pushes instructions into active voice sessions and prompts reflect desktop capability", async () => {
    f = await setup();
    const fake = fakeOpenAi();
    const sentFrames: Record<string, unknown>[] = [];
    const d = voiceDeps(f, {
      fetch: fake.fetch,
      desktopAvailable: async () => true,
      openSideband: () => ({
        send: (data: string) => {
          sentFrames.push(JSON.parse(data) as Record<string, unknown>);
        },
        close: () => {},
      }),
    });
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, KEY);

    const agentDm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const started = await startLiveSession(d, f.owner.id, f.org.id, {
      kind: "agent",
      sdp: "v=0",
      channelId: agentDm.id,
      agentId: f.agent.id,
    });
    if (started.transport !== "webrtc") throw new Error("expected webrtc session");

    // Prompt included desktop screen-sharing capability because desktopAvailable returned true.
    const sentSession = fake.bodies[0]?.session as { instructions?: string } | undefined;
    expect(sentSession?.instructions).toContain("You have a computer whose screen you can share live in this call");

    // Turning screen on and off sends live status notes to the active voice session.
    await setLiveCallScreen(d, { orgId: f.org.id, agentId: f.agent.id, on: true, sessionId: started.id });
    expect(
      sentFrames.some(
        (frame) =>
          frame.type === "session.instructions.append" &&
          String(frame.content).includes("computer screen is now shared live"),
      ),
    ).toBe(true);

    await setLiveCallScreen(d, { orgId: f.org.id, agentId: f.agent.id, on: false, sessionId: started.id });
    expect(
      sentFrames.some(
        (frame) =>
          frame.type === "session.instructions.append" &&
          String(frame.content).includes("computer screen is no longer shared"),
      ),
    ).toBe(true);

    // Putting a live file on stage sends its kind and title to the active voice session.
    const sheet = await makeLiveFile(f, "spreadsheet", { title: "Planilha de versões" });
    await setLiveCallStage(d, {
      orgId: f.org.id,
      agentId: f.agent.id,
      work: { fileId: sheet.id, kind: "spreadsheet" },
      sessionId: started.id,
    });
    expect(
      sentFrames.some(
        (frame) =>
          frame.type === "session.instructions.append" &&
          String(frame.content).includes('spreadsheet "Planilha de versões"'),
      ),
    ).toBe(true);

    // Prompt helper distinguishes hasComputer: false.
    const noComputerPrompt = callInstructions({
      agent: { id: f.agent.id, name: "Lia", role: "Ops", instructions: "" },
      others: [],
      people: ["Wesley"],
      orgName: "Acme",
      orgContext: "",
      channel: "geral",
      recent: [],
      callSoFar: [],
      host: true,
      language: "pt-BR",
      hasComputer: false,
    });
    expect(noComputerPrompt).toContain("You don't have a computer screen to share");
    const oneToOneNoComputer = agentCallInstructions({
      agent: { id: f.agent.id, name: "Lia", role: "Ops", instructions: "" },
      person: "Wesley",
      orgName: "Acme",
      orgContext: "",
      recent: [],
      language: "pt-BR",
      hasComputer: false,
    });
    expect(oneToOneNoComputer).toContain("Never claim you are sharing your computer screen");

    await endLiveSession(d, f.owner.id, f.org.id, started.id);
  });
});
