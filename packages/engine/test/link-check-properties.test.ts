import { afterEach, expect, test } from "bun:test";
import { countQueries, schema } from "@dougbot/db";
import { filePath, type LinkCheck } from "@dougbot/tokens/message-links";
import {
  addChannelMember,
  checkLinksAsRecipient,
  createArtifact,
  createChannel,
  createIssue,
  createRole,
  deleteArtifact,
  enableCaches,
  type FileSharing,
  openDm,
  openFileConversation,
  openTaskConversation,
  personOpensArtifact,
  setFileSharing,
  setMemberRoles,
  setPortalCardFiles,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { makeLiveFile } from "./live-fixtures";

let f: Fixture;
afterEach(async () => {
  enableCaches(false);
  setPortalCardFiles(null);
  await f?.close();
});

const person = (userId: string) => ({ type: "person" as const, userId });
async function documentIn(userId: string, channelId: string | null) {
  return (
    await createArtifact(f.artifactDeps, person(userId), f.org.id, {
      title: "Draft",
      channelId,
      content: { kind: "document", markdown: "# Proposal" },
    })
  ).id;
}

function check(userId: string, channelId: string, urls: string[]) {
  return checkLinksAsRecipient(
    {
      db: f.db,
      fetch: (async (_url: string): Promise<Response> => {
        throw Error("unexpected request");
      }) as typeof fetch,
    },
    { userId, channelId, urls, orgId: f.org.id },
  );
}

// Use the single-person open path as the oracle, including for a sender outside a channel's membership.
async function compare(channelId: string, people: string[], ids: string[]) {
  const links = ids.map((id) => filePath(f.org.id, id));
  const reads = await Promise.all(
    people.map((user) => Promise.all(ids.map((id) => personOpensArtifact(f.db, user, f.org.id, id)))),
  );
  for (const [sender, user] of people.entries()) {
    const expected = links.map<LinkCheck>((url, i) => {
      if (!reads[sender]?.[i]) return { url, verdict: "unchecked" };
      const blocked = reads.filter((r) => !r[i]).length;
      return blocked ? { url, verdict: "asks_access", blocked } : { url, verdict: "open" };
    });
    expect(await check(user, channelId, links)).toEqual(expected);
  }
}

test("every share mode and revocation agrees with individual opens, including admins outside DMs (e032f9a290)", async () => {
  f = await setup();
  const { db, org, owner, agent } = f;
  const bia = await addMember(db, org.id, "member", "bia");
  const caio = await addMember(db, org.id, "member", "caio");
  const room = await createChannel(db, owner.id, org.id, { name: "team", visibility: "private" });
  for (const userId of [bia.id, caio.id]) await addChannelMember(db, owner.id, org.id, room.id, { userId });
  const dm = await openDm(db, bia.id, org.id, { agentId: agent.id });
  const file = await documentIn(bia.id, dm.id);
  const drive = await documentIn(bia.id, null);
  const role = await createRole(db, owner.id, org.id, { name: "Reviewers", permissions: [] });
  const everyone = [owner.id, bia.id, caio.id];
  const verify = () => compare(room.id, everyone, [file, drive]);
  const shares: Partial<FileSharing>[] = [
    { mode: "conversation" },
    { mode: "people", userIds: [caio.id] },
    { mode: "people", roleIds: [role.id] },
    { mode: "everyone" },
    { mode: "conversation" },
  ];
  for (const share of shares) {
    for (const id of [file, drive]) await setFileSharing(f.artifactDeps, bia.id, org.id, id, share);
    await verify();
    if ("roleIds" in share) {
      for (const roles of [[role.id], []]) {
        await setMemberRoles(db, owner.id, org.id, caio.id, roles);
        await verify();
      }
    }
  }
  await compare(dm.id, [bia.id], [file, drive]);
});

test("task and live file conversations follow their readers in both directions (bfc22fe4f3)", async () => {
  f = await setup();
  const { db, org, owner, agent, pubsub } = f;
  const bia = await addMember(db, org.id, "member", "bia");
  const caio = await addMember(db, org.id, "member", "caio");
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const hidden = await documentIn(owner.id, dm.id);
  const issue = await createIssue({ db, pubsub }, person(owner.id), org.id, {
    title: "Restricted",
    audience: { mode: "people", userIds: [bia.id, owner.id] },
  });
  const task = await openTaskConversation(db, person(owner.id), org.id, issue.id);
  const sheet = await makeLiveFile(f, "spreadsheet", { channelId: dm.id });
  await setFileSharing(f.artifactDeps, owner.id, org.id, sheet.id, { mode: "people", userIds: [bia.id] });
  const live = await openFileConversation(f.artifactDeps, owner.id, org.id, sheet.id);
  const nested = await makeLiveFile(f, "slides", { channelId: live.channelId });
  const inner = await openFileConversation(f.artifactDeps, owner.id, org.id, nested.id);
  const docs = [hidden];
  for (const { channelId } of [task, live, inner]) {
    docs.push(await documentIn(owner.id, channelId));
    await compare(channelId, [owner.id, bia.id], docs);
  }
  const both = await openDm(db, owner.id, org.id, { userId: caio.id });
  await compare(both.id, [owner.id, caio.id], docs);
});

test("team attachments, bridge failures, duplicate versions, missing, foreign and trashed files (629fd02acc)", async () => {
  f = await setup();
  const { db, org, owner, agent, pubsub } = f;
  const bia = await addMember(db, org.id, "member", "bia");
  const both = await openDm(db, owner.id, org.id, { userId: bia.id });
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const taskFile = await documentIn(owner.id, dm.id);
  const bridgeFile = await documentIn(owner.id, dm.id);
  await createIssue({ db, pubsub }, person(owner.id), org.id, { title: "Team", linkFileIds: [taskFile] });
  const verify = () => compare(both.id, [owner.id, bia.id], [taskFile, bridgeFile]);
  await verify();
  setPortalCardFiles(async () => new Set([bridgeFile]));
  await verify();
  setPortalCardFiles(async () => {
    throw Error("offline");
  });
  await verify();
  const link = filePath(org.id, bridgeFile);
  const version = filePath(org.id, bridgeFile, 2);
  const missing = filePath(org.id, crypto.randomUUID());
  const foreign = filePath(crypto.randomUUID(), bridgeFile);
  const urls = [link, link, version, missing, foreign];
  expect(await check(owner.id, both.id, urls)).toEqual([
    ...[link, version].map<LinkCheck>((url) => ({ url, verdict: "asks_access", blocked: 1 })),
    ...[missing, foreign].map<LinkCheck>((url) => ({ url, verdict: "unchecked" })),
  ]);
  await deleteArtifact(f.artifactDeps, owner.id, org.id, bridgeFile);
  expect(await check(owner.id, both.id, urls)).toEqual(
    [...new Set(urls)].map<LinkCheck>((url) => ({ url, verdict: "unchecked" })),
  );
});

test("five files use a bounded number of queries as the channel grows, with and without caches", async () => {
  f = await setup();
  const { db, org, owner, general, agent } = f;
  const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
  const urls: string[] = [];
  for (let i = 0; i < 5; i++) urls.push(filePath(org.id, await documentIn(owner.id, dm.id)));
  let added = 0;
  for (const size of [1, 20, 120]) {
    const more = Array.from({ length: size - added }, (_, i) => {
      const id = `reader${added + i}`;
      return { id, name: id, email: `${id}@example.test` };
    });
    added = size;
    await db.insert(schema.users).values(more);
    await db
      .insert(schema.organizationMembers)
      .values(more.map(({ id }) => ({ userId: id, orgId: org.id, role: "member" as const })));
    await db
      .insert(schema.channelMembers)
      .values(more.map(({ id }) => ({ userId: id, orgId: org.id, channelId: general.id })));
    const read = () => check(owner.id, general.id, urls);
    for (const cache of [false, true]) {
      enableCaches(cache);
      if (cache) await read();
      const { queries, result } = await countQueries(read);
      expect(queries).toBeLessThanOrEqual(cache ? 1 : 2);
      expect(result).toEqual(urls.map<LinkCheck>((url) => ({ url, verdict: "asks_access", blocked: size })));
    }
    enableCaches(false);
  }
});

test("relative sign-in redirects and unreadable HTML cannot give a positive receipt or lose sibling checks", async () => {
  f = await setup();
  const { db, org, owner, general } = f;
  const good = filePath(org.id, await documentIn(owner.id, general.id));
  const asked: string[] = [];
  const open = (async (url: string) => {
    asked.push(url);
    if (url.endsWith("broken"))
      return new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(Error("disconnected"));
          },
        }),
        { headers: { "content-type": "text/html" } },
      );
    if (url.includes("redirect"))
      return new Response(null, { status: 302, headers: { location: url.split("redirect")[1] ?? "" } });
    return new Response("OK");
  }) as typeof fetch;
  const read = (urls: string[]) =>
    checkLinksAsRecipient({ db, fetch: open }, { userId: owner.id, orgId: org.id, channelId: general.id, urls });
  for (const path of ["/login", "/users/sign_in?next=/", "/auth/sso"]) {
    const url = `https://docs.example/redirect${path}`;
    expect(await read([url])).toEqual([{ url, verdict: "asks_access" }]);
    expect(asked.splice(0)).toEqual([url]);
  }
  const broken = "https://docs.example/broken";
  expect(await read([broken, good])).toEqual([
    { url: broken, verdict: "unchecked" },
    { url: good, verdict: "open" },
  ]);
});
