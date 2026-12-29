import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { composioToolkitUrl } from "../src/connectors/presets";
import { insertMessage } from "../src/messages";
import { postDrafts } from "../src/post-drafts";
import { addRunStep } from "../src/runs";
import type { Approval } from "../src/tools/gateway";
import { type Fixture, mentionRun, setupEach } from "./fixtures";

/** Post and message drafts as their cards draw them (docs/adr/doug-0140-post-draft-cards.md). */

const setup = setupEach(afterEach);

async function connection(f: Fixture, toolkit: string, account: string) {
  const [row] = await f.db
    .insert(schema.connectorConnections)
    .values({
      orgId: f.org.id,
      connector: "custom",
      label: toolkit === "linkedin" ? "LinkedIn" : "Instagram",
      toolPrefix: toolkit,
      serverUrl: composioToolkitUrl(toolkit),
      accountLabel: account,
      authType: "oauth",
    })
    .returning();
  if (!row) throw new Error("no connection");
  return row;
}

async function run(f: Fixture) {
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body: "@dev faz uns posts do lançamento",
  });
  const row = await mentionRun(f, msg.id);
  return row;
}

const asked = (over: Partial<Approval>) => ({ id: crypto.randomUUID(), runId: null, params: {}, ...over }) as Approval;

test("a LinkedIn post and a share: the member, the words, the link; any other call of the connection is no draft", async () => {
  const f = await setup();
  const li = await connection(f, "linkedin", "Ana Ribeiro");
  const post = asked({
    tool: "linkedin_create_linked_in_post",
    connectionId: li.id,
    params: { author: "urn:li:person:1", commentary: "Lançamos hoje!", visibility: "PUBLIC" },
  });
  const share = asked({
    tool: "linkedin_create_article_or_url_share",
    connectionId: li.id,
    params: { commentary: "Leia o post", source_url: "https://acme.com/blog" },
  });
  const other = asked({ tool: "linkedin_delete_post", connectionId: li.id, params: { post_urn: "x" } });
  const out = await postDrafts(f.db, [post, share, other]);
  expect(out.get(post.id)).toEqual({
    network: "linkedin",
    kind: "post",
    account: "Ana Ribeiro",
    to: null,
    text: "Lançamos hoje!",
    media: 0,
    link: null,
  });
  expect(out.get(share.id)).toMatchObject({ text: "Leia o post", link: "https://acme.com/blog" });
  expect(out.has(other.id)).toBe(false);
});

test("an Instagram publish shows the words and the picture of the container it names, made earlier in its run", async () => {
  const f = await setup();
  const ig = await connection(f, "instagram", "acme");
  const r = await run(f);
  await addRunStep(f.db, r, "tool_call", {
    toolUseId: "tu_1",
    name: "instagram_post_ig_user_media",
    input: { ig_user_id: "1", image_url: "https://acme.com/a.png", caption: "Novidade no ar ✨" },
  });
  await addRunStep(f.db, r, "tool_result", {
    toolUseId: "tu_1",
    name: "instagram_post_ig_user_media",
    isError: false,
    content: '{"id":"17890000"}',
  });
  const publish = asked({
    tool: "instagram_post_ig_user_media_publish",
    connectionId: ig.id,
    runId: r.id,
    params: { ig_user_id: "1", creation_id: "17890000" },
  });
  const dm = asked({
    tool: "instagram_send_text_message",
    connectionId: ig.id,
    params: { recipient_id: "ana", text: "Oi!" },
  });
  const out = await postDrafts(f.db, [publish, dm]);
  expect(out.get(publish.id)).toEqual({
    network: "instagram",
    kind: "post",
    account: "@acme",
    to: null,
    text: "Novidade no ar ✨",
    media: 1,
    link: null,
  });
  expect(out.get(dm.id)).toMatchObject({ kind: "message", to: "@ana", text: "Oi!" });
});
