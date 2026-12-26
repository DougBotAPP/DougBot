import { afterEach, describe, expect, test } from "bun:test";
import { chatActivityTopic, type RealtimeEvent, userTopic } from "@dougbot/adapters";
import {
  activityAudience,
  activityAuthorName,
  activityDelta,
  activityFor,
  addChannelMember,
  countUnreadThreads,
  countWaitingThreads,
  createThreadFromRange,
  deleteThread,
  getThread,
  insertMessage,
  listChannels,
  listDms,
  listMembers,
  markChannelRead,
  markThreadRead,
  messageView,
  moveContextIntoThread,
  openDm,
  postPersonMessage,
  publishMessageCreated,
  returnContextToChannel,
  setChannelMuted,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

/** Unread marks: mentions, muting, threads I follow, and every device hearing reads. */

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const deps = () => ({ db: f.db, pubsub: f.pubsub });
const post = (userId: string, channelId: string, body: string, threadId?: string) =>
  postPersonMessage(deps(), userId, f.org.id, channelId, { body, ...(threadId ? { threadId } : {}) });
const general = async (userId: string) => {
  const found = (await listChannels(f.db, userId, f.org.id)).find((c) => c.id === f.general.id);
  if (!found) throw new Error("general not listed");
  return found;
};
/** PGlite counts whole milliseconds: what comes next lands after a join or a read. */
const nextMillisecond = () => Bun.sleep(2);
const heard = (userId: string) => {
  const events: RealtimeEvent[] = [];
  f.pubsub.subscribe(userTopic(f.org.id, userId), (e) => events.push(e));
  return events;
};

async function withBia() {
  const bia = await addMember(f.db, f.org.id, "member", "bia");
  await listMembers(f.db, f.org.id); // assigns handles: "@bia" resolves
  await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bia.id });
  await nextMillisecond();
  return bia;
}

describe("channels: mentions and muting", () => {
  test("mentions of me are counted apart; muting keeps them and says so", async () => {
    f = await setup();
    const bia = await withBia();
    await post(f.owner.id, f.general.id, "hello all");
    await post(f.owner.id, f.general.id, "@bia can you look?");
    expect(await general(bia.id)).toMatchObject({ unreadCount: 2, mentionCount: 1, muted: false });
    // Mine never count, mention or not.
    expect(await general(f.owner.id)).toMatchObject({ unreadCount: 0, mentionCount: 0 });

    const events = heard(bia.id);
    await setChannelMuted(f.db, bia.id, f.org.id, f.general.id, true, f.pubsub);
    expect(events).toContainEqual({ type: "channel.muted", channelId: f.general.id, muted: true });
    expect((await general(bia.id)).muted).toBe(true);
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "@bia again");
    expect((await general(bia.id)).mentionCount).toBeGreaterThanOrEqual(1);
    // Reading keeps the choice.
    await markChannelRead(f.db, bia.id, f.org.id, f.general.id);
    expect(await general(bia.id)).toMatchObject({ unreadCount: 0, mentionCount: 0, muted: true });
    await setChannelMuted(f.db, bia.id, f.org.id, f.general.id, false, f.pubsub);
    expect((await general(bia.id)).muted).toBe(false);
  });

  test("muting a channel I never opened keeps what's unread there, mentions included", async () => {
    f = await setup();
    const bia = await withBia();
    await post(f.owner.id, f.general.id, "@bia welcome");
    await nextMillisecond();
    await setChannelMuted(f.db, bia.id, f.org.id, f.general.id, true, f.pubsub);
    expect(await general(bia.id)).toMatchObject({ unreadCount: 1, mentionCount: 1, muted: true });
    await setChannelMuted(f.db, bia.id, f.org.id, f.general.id, false, f.pubsub);
    expect(await general(bia.id)).toMatchObject({ unreadCount: 1, mentionCount: 1, muted: false });
  });

  test("a mention past the first 100 unread still counts", async () => {
    f = await setup();
    const bia = await withBia();
    for (let i = 0; i < 120; i++)
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
        body: `step ${i}`,
      });
    await post(f.owner.id, f.general.id, "@bia one for you");
    expect(await general(bia.id)).toMatchObject({ unreadCount: 100, mentionCount: 1 });
  });

  test("only members mute", async () => {
    f = await setup();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    await expect(setChannelMuted(f.db, bia.id, f.org.id, f.general.id, true)).rejects.toThrow("Channel not found");
  });

  test("a DM can't be muted (its lists count every unread message)", async () => {
    f = await setup();
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await expect(setChannelMuted(f.db, f.owner.id, f.org.id, dm.id, true)).rejects.toMatchObject({
      code: "channel.mute_dm",
    });
  });
});

describe("reads reach my other devices", () => {
  test("reading a channel or a DM is heard on my own topic", async () => {
    f = await setup();
    const events = heard(f.owner.id);
    const at = new Date("2026-11-02T10:00:00.000Z");
    await markChannelRead(f.db, f.owner.id, f.org.id, f.general.id, at, f.pubsub);
    expect(events).toContainEqual({
      type: "channel.read",
      channelId: f.general.id,
      userId: f.owner.id,
      lastReadAt: at.toISOString(),
    });
  });
});

describe("DMs with agents", () => {
  test("the agent's messages are unread for me; mine never", async () => {
    f = await setup();
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await markChannelRead(f.db, f.owner.id, f.org.id, dm.id);
    await nextMillisecond();
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: dm.id,
      author: { type: "person", userId: f.owner.id },
      body: "status?",
    });
    for (const body of ["on it", "done"])
      await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: dm.id,
        author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
        body,
      });
    const found = (await listDms(f.db, f.owner.id, f.org.id)).find((d) => d.channelId === dm.id);
    expect(found?.unread).toBe(2);
  });
});

describe("threads I follow", () => {
  test("a reply is unread in the thread until I read it there; the channel's count follows", async () => {
    f = await setup();
    const bia = await withBia();
    const root = await post(bia.id, f.general.id, "Release checklist");
    await markChannelRead(f.db, bia.id, f.org.id, f.general.id);
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "first reply", root.id);
    await post(f.owner.id, f.general.id, "second reply", root.id);
    expect((await getThread(f.db, bia.id, f.org.id, root.id)).unread).toBe(2);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(1);
    expect((await general(bia.id)).unreadCount).toBe(2);
    // Ana wrote the replies: nothing unread for her.
    expect((await getThread(f.db, f.owner.id, f.org.id, root.id)).unread).toBe(0);

    const events = heard(bia.id);
    await markThreadRead(deps(), bia.id, f.org.id, root.id);
    expect(events.map((e) => e.type)).toContain("thread.read");
    expect((await getThread(f.db, bia.id, f.org.id, root.id)).unread).toBe(0);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(0);
    expect((await general(bia.id)).unreadCount).toBe(0);

    await nextMillisecond();
    await post(f.owner.id, f.general.id, "third reply", root.id);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(1);
  });

  test("reading the channel leaves a followed thread's replies unread (they aren't shown there)", async () => {
    f = await setup();
    const bia = await withBia();
    const root = await post(bia.id, f.general.id, "Release checklist");
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "a reply", root.id);
    await nextMillisecond();
    await markChannelRead(f.db, bia.id, f.org.id, f.general.id);
    expect((await getThread(f.db, bia.id, f.org.id, root.id)).unread).toBe(1);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(1);
    expect((await general(bia.id)).unreadCount).toBe(0);
  });

  test("only a reply that mentions me makes a thread wait on me; reading it there clears it", async () => {
    f = await setup();
    const bia = await withBia();
    const root = await post(bia.id, f.general.id, "Release checklist");
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "a reply", root.id);
    // Unread, followed, and nothing for her: the red count stays empty.
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(1);
    expect(await countWaitingThreads(f.db, bia.id, f.org.id)).toBe(0);
    await post(f.owner.id, f.general.id, "@bia can you check?", root.id);
    expect(await countWaitingThreads(f.db, bia.id, f.org.id)).toBe(1);
    expect(await countWaitingThreads(f.db, f.owner.id, f.org.id)).toBe(0);
    await markThreadRead(deps(), bia.id, f.org.id, root.id);
    expect(await countWaitingThreads(f.db, bia.id, f.org.id)).toBe(0);
  });

  test("a thread I don't follow is never unread", async () => {
    f = await setup();
    const bia = await withBia();
    const root = await post(f.owner.id, f.general.id, "Ana's topic");
    await post(f.owner.id, f.general.id, "a reply", root.id);
    expect((await getThread(f.db, bia.id, f.org.id, root.id)).unread).toBe(0);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(0);
  });
});

describe("threads I don't follow", () => {
  test("a mention of me in one still counts, red, and reaches my sockets", async () => {
    f = await setup();
    const bia = await withBia();
    const root = await post(f.owner.id, f.general.id, "Ana's topic");
    await markChannelRead(f.db, bia.id, f.org.id, f.general.id);
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "just a reply", root.id);
    await post(f.owner.id, f.general.id, "@bia can you check?", root.id);
    expect(await general(bia.id)).toMatchObject({ unreadCount: 1, mentionCount: 1 });
    expect((await activityAudience(f.db, f.general.id, root.id, [bia.id])).userIds.has(bia.id)).toBe(true);
    expect((await activityAudience(f.db, f.general.id, root.id)).userIds.has(bia.id)).toBe(false);
  });
});

describe("messages moved into a thread (Tirar do canal)", () => {
  test("aren't unread replies for the people who follow it", async () => {
    f = await setup();
    const bia = await withBia();
    const a = await post(f.owner.id, f.general.id, "Onboarding is too long");
    await post(bia.id, f.general.id, "Agree, step 3");
    const c = await post(f.owner.id, f.general.id, "Cut it to 2 steps");
    const thread = await createThreadFromRange(deps(), f.owner.id, {
      orgId: f.org.id,
      channelId: f.general.id,
      firstMessageId: a.id,
      lastMessageId: c.id,
    });
    await moveContextIntoThread(deps(), f.owner.id, f.org.id, thread.id);
    expect((await getThread(f.db, bia.id, f.org.id, thread.id)).unread).toBe(0);
    expect(await countUnreadThreads(f.db, bia.id, f.org.id)).toBe(0);
    await nextMillisecond();
    await post(f.owner.id, f.general.id, "a real reply", thread.id);
    expect((await getThread(f.db, bia.id, f.org.id, thread.id)).unread).toBe(1);
  });
});

describe("live", () => {
  test("a new message says which channel moved, and what it changes in the members' lists, for the sockets to relay", async () => {
    f = await setup();
    const events: RealtimeEvent[] = [];
    f.pubsub.subscribe(chatActivityTopic, (e) => events.push(e));
    const m = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "secret plans",
    });
    await publishMessageCreated(f.pubsub, messageView(m));
    expect(events).toEqual([
      {
        type: "channel.activity",
        channelId: f.general.id,
        threadId: null,
        authorUserId: f.owner.id,
        mentionedUserIds: [],
        // docs/adr/doug-0238-channel-activity-delta.md: only what the channel list shows, to the channel's members.
        message: {
          id: m.id,
          at: m.createdAt.toISOString(),
          unread: true,
          last: {
            authorType: "person",
            authorId: f.owner.id,
            authorName: null,
            preview: "secret plans",
            meta: null,
            mediaKind: null,
          },
        },
      },
    ]);
  });

  test("many mentions keep channel.activity under Postgres NOTIFY limit by dropping the delta", async () => {
    f = await setup();
    const events: RealtimeEvent[] = [];
    f.pubsub.subscribe(chatActivityTopic, (e) => events.push(e));
    const m = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "a".repeat(140),
    });
    const manyMentions = Array.from(
      { length: 160 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
    );
    await publishMessageCreated(f.pubsub, { ...messageView(m), mentionedUserIds: manyMentions });
    expect(events).toHaveLength(1);
    expect((events[0] as { message?: unknown }).message).toBeNull();
  });

  test("activityDelta matches listChannels across all message kinds, muted channels, and thread removals", async () => {
    f = await setup();
    const bia = await withBia();
    const runId = Bun.randomUUIDv7();
    const appId = Bun.randomUUIDv7();
    const agentAuthor = {
      type: "agent" as const,
      agentId: f.agent.id,
      runId: null,
      hop: 1,
      stretchId: null,
    };
    const personAuthor = { type: "person" as const, userId: f.owner.id };
    const gifMedia = {
      kind: "gif",
      provider: "giphy",
      id: "gif-party-1",
      title: "party",
      width: 240,
      height: 180,
    };

    const serializeLast = (last: Awaited<ReturnType<typeof general>>["lastMessage"]): Record<string, unknown> | null =>
      last ? { ...last, createdAt: last.createdAt.toISOString() } : null;

    // Track Bia's channel state incrementally from `activityDelta` + `activityFor` and assert 100% parity with `listChannels`.
    let state = await general(bia.id);
    let heldUnread = state.unreadCount;
    let heldMentions = state.mentionCount;
    let heldLast = serializeLast(state.lastMessage);

    const expectParity = async (
      m: Awaited<ReturnType<typeof insertMessage>>,
      expected: "delta" | "quiet" | "refetch",
    ) => {
      const view = messageView(m);
      const delta = activityDelta(view);
      const fresh = await general(bia.id);
      if (expected === "refetch") {
        expect(delta).toBeNull();
        // Server list is read on null delta; sync our baseline to server state for subsequent checks.
        heldUnread = fresh.unreadCount;
        heldMentions = fresh.mentionCount;
        heldLast = serializeLast(fresh.lastMessage);
        return;
      }
      expect(delta).not.toBeNull();
      if (!delta) return;
      const authorName = delta.last ? await activityAuthorName(f.db, delta.last) : null;
      const mentioned = view.mentionedUserIds.includes(bia.id);
      const forBia = activityFor(delta, authorName, mentioned);
      if (expected === "quiet") {
        expect(forBia.unread).toBe(false);
        expect(forBia.mention).toBe(false);
        expect(forBia.last).toBeNull();
      } else {
        expect(forBia.unread).toBe(true);
        expect(forBia.last).not.toBeNull();
        heldUnread = Math.min(100, heldUnread + 1);
        if (forBia.mention) heldMentions = Math.min(100, heldMentions + 1);
        heldLast = forBia.last as Record<string, unknown>;
      }
      expect({
        unreadCount: heldUnread,
        mentionCount: heldMentions,
        lastMessage: heldLast,
      }).toEqual({
        unreadCount: fresh.unreadCount,
        mentionCount: fresh.mentionCount,
        lastMessage: serializeLast(fresh.lastMessage),
      });
    };

    const emit = async (
      input: {
        author: Parameters<typeof insertMessage>[1]["author"];
        body: string;
        meta?: Record<string, unknown>;
        threadId?: string | null;
      },
      expected: "delta" | "quiet" | "refetch",
    ) => {
      await nextMillisecond();
      const m = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        ...input,
      });
      await expectParity(m, expected);
      return m;
    };

    // 1. Plain person message & @mention
    const root = await emit({ author: personAuthor, body: "hello everyone" }, "delta");
    await emit({ author: personAuthor, body: "@bia please check this" }, "delta");

    // 2. Agent reply (authorName lookup)
    await emit({ author: agentAuthor, body: "Checking the deploy now." }, "delta");

    // 3. Agent reply with stray directive only + attachment (must strip stray directive identically to listChannels)
    await emit(
      {
        author: agentAuthor,
        body: "::block[01950000-0000-7000-8000-000000000001]",
        meta: { artifacts: [{ id: Bun.randomUUIDv7(), title: "report.pdf" }] },
      },
      "delta",
    );
    expect(heldLast).toMatchObject({ preview: "report.pdf", mediaKind: "file" });

    // 4. Quiet notices (agent-only & quiet) change neither unread nor preview
    await emit(
      { author: agentAuthor, body: "internal note", meta: { notice: { kind: "agent_note", text: "internal" } } },
      "quiet",
    );
    await emit(
      { author: agentAuthor, body: "task stopped", meta: { notice: { kind: "run_stopped", text: "stopped" } } },
      "quiet",
    );
    await emit(
      { author: agentAuthor, body: "follow up", meta: { notice: { kind: "follow_up", text: "later" } } },
      "quiet",
    );

    // 5. Visible notices (routine_handoff & github_event)
    await emit(
      {
        author: agentAuthor,
        body: "Daily digest ready",
        meta: { notice: { kind: "routine_handoff", text: "Daily digest ready" } },
      },
      "delta",
    );
    await emit(
      {
        author: agentAuthor,
        body: "PR merged",
        meta: { notice: { kind: "github_event", text: "Shipped fix", refs: { event: "merged", who: "Ana" } } },
      },
      "delta",
    );

    // 6. sayNow & quick ack lines
    await emit({ author: agentAuthor, body: "Vou olhar agora.", meta: { sayNow: { runId } } }, "delta");
    await emit({ author: agentAuthor, body: "Deixa comigo.", meta: { ack: { runId } } }, "delta");

    // 7. GIF-only message & silent mediaAfter GIF after reply
    const gifMsg = await emit({ author: personAuthor, body: "", meta: { media: gifMedia } }, "delta");
    expect(heldLast).toMatchObject({ preview: "", mediaKind: "gif" });
    await emit({ author: agentAuthor, body: "", meta: { media: gifMedia, mediaAfter: gifMsg.id } }, "quiet");

    // 8. Silent auto-work anchor
    await emit({ author: agentAuthor, body: "Working in background", meta: { longWork: { silent: true } } }, "quiet");

    // 9. Attachment-only messages (photo & generic file)
    await emit(
      {
        author: personAuthor,
        body: "",
        meta: { artifacts: [{ id: Bun.randomUUIDv7(), title: "shot.png", width: 800, height: 600 }] },
      },
      "delta",
    );
    expect(heldLast).toMatchObject({ preview: "shot.png", mediaKind: "photo" });
    await emit(
      { author: personAuthor, body: "", meta: { artifacts: [{ id: Bun.randomUUIDv7(), title: "brief.pdf" }] } },
      "delta",
    );
    expect(heldLast).toMatchObject({ preview: "brief.pdf", mediaKind: "file" });

    // 10. Long body (> 140 chars truncation parity)
    await emit({ author: personAuthor, body: "alpha beta gamma ".repeat(20) }, "delta");

    // 11. Integration app message (`authorType: "app"`)
    await emit(
      {
        author: { type: "app", appId },
        body: "Release v42 deployed",
        meta: { app: { id: appId, name: "Deploy Bot", color: "teal", sender: null } },
      },
      "delta",
    );
    expect(heldLast).toMatchObject({ authorType: "app", authorId: null, authorName: "Deploy Bot" });

    // 12. Muted channel: unreadCount and mentionCount still match listChannels (UI hides unread pill via `muted: true`)
    await setChannelMuted(f.db, bia.id, f.org.id, f.general.id, true, f.pubsub);
    await emit({ author: personAuthor, body: "quiet channel chat" }, "delta");
    await emit({ author: personAuthor, body: "@bia ping in muted channel" }, "delta");
    state = await general(bia.id);
    expect(state.muted).toBe(true);
    expect(state.mentionCount).toBe(2);

    // 13. Person routine call (counts unread without becoming preview) -> delta is null (refetch)
    await emit(
      { author: personAuthor, body: "Run routine", meta: { routine: { id: "r1", name: "Daily" } } },
      "refetch",
    );

    // 14. Thread reply -> delta is null (refetch)
    await emit({ author: personAuthor, body: "@bia thread reply", threadId: root.id }, "refetch");

    // 15. Deleting a thread root or moving/returning messages resets channel.activity (message: null)
    const activityEvents: RealtimeEvent[] = [];
    f.pubsub.subscribe(chatActivityTopic, (e) => activityEvents.push(e));
    const m1 = await post(f.owner.id, f.general.id, "range start");
    const m2 = await post(f.owner.id, f.general.id, "range end");
    const thread = await createThreadFromRange(deps(), f.owner.id, {
      orgId: f.org.id,
      channelId: f.general.id,
      firstMessageId: m1.id,
      lastMessageId: m2.id,
    });
    activityEvents.length = 0;
    await moveContextIntoThread(deps(), f.owner.id, f.org.id, thread.id);
    expect(activityEvents).toContainEqual({
      type: "channel.activity",
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: null,
      authorUserId: null,
      mentionedUserIds: [],
      message: null,
    });
    activityEvents.length = 0;
    await returnContextToChannel(deps(), f.owner.id, f.org.id, thread.id);
    expect(activityEvents).toContainEqual({
      type: "channel.activity",
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: null,
      authorUserId: null,
      mentionedUserIds: [],
      message: null,
    });
    activityEvents.length = 0;
    await deleteThread(deps(), f.owner.id, f.org.id, thread.id);
    expect(activityEvents).toContainEqual({
      type: "channel.activity",
      orgId: f.org.id,
      channelId: f.general.id,
      threadId: null,
      authorUserId: null,
      mentionedUserIds: [],
      message: null,
    });
  });
});
