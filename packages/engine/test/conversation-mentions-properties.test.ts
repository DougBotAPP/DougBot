import { afterEach, expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import {
  addChannelMember,
  createChannel,
  createIssue,
  openFileConversation,
  openTaskConversation,
  unreadFileConversations,
  unreadTaskConversations,
} from "../src";
import { addMember, setupEach } from "./fixtures";
import { makeLiveFile } from "./live-fixtures";

const setup = setupEach(afterEach);

for (const kind of ["task", "file"] as const) {
  test(`5c09859715 9a7ddd9d17: ${kind} mentions survive an overflowing unread count only while access lasts`, async () => {
    const f = await setup();
    const { db, org, owner, agent } = f;
    const peer = await addMember(db, org.id, "member");
    const secret = await createChannel(db, owner.id, org.id, { name: "secret", visibility: "private" });
    await addChannelMember(db, owner.id, org.id, secret.id, { userId: peer.id });
    const input = { title: "Review", channelId: secret.id };
    const actor = { type: "person" as const, userId: owner.id };
    const item =
      kind === "task" ? await createIssue({ db }, actor, org.id, input) : await makeLiveFile(f, "canvas", input);
    const at =
      kind === "task"
        ? await openTaskConversation(db, actor, org.id, item.id)
        : await openFileConversation(f.artifactDeps, owner.id, org.id, item.id);
    const key = kind === "task" ? { issueId: item.id } : { artifactId: item.id };
    const read = (id: string): Promise<Array<{ unread: number; mentions: number } & typeof key>> =>
      kind === "task" ? unreadTaskConversations(db, id, org.id) : unreadFileConversations(db, id, org.id);
    let named = 0;
    for (const [size, mentions] of [
      [101, false],
      [1, true],
      [98, true],
      [1, true],
      [3, true],
    ] as const) {
      await db.insert(schema.messages).values(
        Array.from({ length: size }, () => ({
          orgId: org.id,
          channelId: at.channelId,
          threadId: at.rootId,
          authorType: "agent" as const,
          authorAgentId: agent.id,
          body: "reply",
          mentionedUserIds: mentions ? [peer.id, owner.id] : [],
        })),
      );
      if (mentions) named = Math.min(100, named + size);
      expect(await read(peer.id)).toEqual(named ? [{ ...key, unread: named, mentions: named }] : []);
      expect(await read(owner.id)).toEqual([{ ...key, unread: 100, mentions: named }]);
    }
    await db.delete(schema.channelMembers).where(eq(schema.channelMembers.userId, peer.id));
    expect(await read(peer.id)).toEqual([]);
  }, 30000);
}
