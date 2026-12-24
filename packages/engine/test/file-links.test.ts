import { afterEach, describe, expect, test } from "bun:test";
import {
  createArtifact,
  createArtifactToolSource,
  fileLink,
  insertMessage,
  setMessageLinkBase,
  type ToolContext,
  withOwnFileLinks,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  setMessageLinkBase("http://localhost:3000");
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const file = (title = "Post") =>
  createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
    title,
    channelId: f.general.id,
    content: { kind: "document", markdown: "# Post" },
  });

describe("a file's link is this server's own (ADR 0157, addendum 2026-12-24)", () => {
  test("a Google address built on a file's id here becomes the file's link, at the server's own address", async () => {
    f = await setup();
    setMessageLinkBase("https://chat.acme.dev/");
    const a = await file();
    const b = await file("Capa");
    const link = (id: string) => `https://chat.acme.dev/org/${f.org.id}/drive?artifact=${id}`;
    expect(fileLink(f.org.id, a.id)).toBe(link(a.id));
    const said = await withOwnFileLinks(
      f.db,
      f.org.id,
      `[Post](https://drive.google.com/open?id=${a.id}), https://drive.google.com/file/d/${b.id.toUpperCase()}/view?usp=sharing. **https://docs.google.com/document/d/${a.id}/edit**`,
    );
    expect(said).toBe(`[Post](${link(a.id)}), ${link(b.id)}. **${link(a.id)}**`);
    expect(await withOwnFileLinks(f.db, f.org.id, said)).toBe(said);
  });

  test("a real Google link, an id that is no file here and other sites stay as written", async () => {
    f = await setup();
    const a = await file();
    const words = [
      "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/view",
      `https://drive.google.com/open?id=${crypto.randomUUID()}`,
      `https://example.com/${a.id}`,
      `https://drive.google.com.example.com/open?id=${a.id}`,
      a.id,
    ].join(" ");
    expect(await withOwnFileLinks(f.db, f.org.id, words)).toBe(words);
    expect(await withOwnFileLinks(f.db, crypto.randomUUID(), `https://drive.google.com/open?id=${a.id}`)).toContain(
      "drive.google.com",
    );
  });

  test("an agent's message is kept with the file's own link, a person's as typed", async () => {
    f = await setup();
    const a = await file();
    const body = `Pronto: https://drive.google.com/open?id=${a.id}`;
    const at = { orgId: f.org.id, channelId: f.general.id, body };
    const agent = await insertMessage(f.db, {
      ...at,
      author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null },
    });
    expect(agent.body).toBe(`Pronto: ${fileLink(f.org.id, a.id)}`);
    const person = await insertMessage(f.db, { ...at, author: { type: "person", userId: f.owner.id } });
    expect(person.body).toBe(body);
  });

  test("saving, listing and sharing a file tell the agent its link", async () => {
    f = await setup();
    const ctx = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: null,
      channelId: f.general.id,
      threadRootId: null,
      triggerMessageId: null,
    } as unknown as ToolContext;
    const tools = await createArtifactToolSource(f.artifactDeps).tools(ctx);
    const call = async (name: string, input: Record<string, unknown>) => {
      const out = await tools.find((t) => t.name === name)?.execute(input, ctx);
      expect(out?.isError).toBeFalsy();
      return out;
    };
    const saved = await call("create_artifact", { title: "Post", kind: "document", markdown: "# Post" });
    const id = (saved?.data as { artifact: { id: string } } | undefined)?.artifact.id ?? "";
    expect(saved?.content).toContain(fileLink(f.org.id, id));
    const listed = (await call("list_artifacts", {}))?.content ?? "";
    expect(listed).toContain(fileLink(f.org.id, "<its id>"));
    expect(listed).toContain(id);
    expect((await call("share_artifact", { artifact_id: id }))?.content).toContain(fileLink(f.org.id, id));
  });
});
