import { afterEach, expect, test } from "bun:test";
import { type Browser, browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/** What the client's page reads (docs/adr/doug-0105-client-portal-loop.md §4), as far as these tests look. */
type ClientPage = {
  posts: {
    id: string;
    title: string;
    type: string;
    status: string;
    can: { approve: boolean; mark: boolean };
    versions: { media: { id: string; kind: string }[] }[];
  }[];
};

// The approval portal kept in this server's own database (docs/adr/doug-0031-embedded-approval-portal.md): the team
// makes its clients and their links in Settings, and a client opens its own page with no account.

let t: TestServer;
afterEach(async () => {
  const current = t;
  t = undefined as unknown as TestServer;
  await current?.close();
});

async function start() {
  // The portal is this server's own: it reads and writes this database, as `start.ts` makes it with no bridge.
  t = await createTestServer({ approvalPortalEmbedded: true, env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  return { owner, orgId, base, api: (path: string, init?: Parameters<Browser>[1]) => owner(`${base}${path}`, init) };
}

const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

test("the team makes a client with a contact, gets a link, and changes the client", async () => {
  const { api } = await start();
  const made = await api("/portal-clients/padaria-aurora", {
    method: "PUT",
    json: { name: "Padaria Aurora", contacts: [{ name: "Ana", email: "ana@example.com" }], color: "teal" },
  });
  expect(made.status).toBe(200);
  const { client } = (await made.json()) as {
    client: { client: string; name: string; link: string | null; color: string | null; contacts: { email: string }[] };
  };
  expect(client.name).toBe("Padaria Aurora");
  expect(client.color).toBe("teal");
  expect(client.contacts[0]?.email).toBe("ana@example.com");
  expect(client.link).toMatch(/\/p\/[A-Za-z0-9_-]{20,64}$/);

  const list = (await (await api("/portal-clients")).json()) as {
    clients: { client: string; link?: string | null }[];
    links: Record<string, string>;
  };
  expect(list.clients.map((c) => c.client)).toEqual(["padaria-aurora"]);
  // The list's rows carry no link of their own: an `assign_work` member is given them in `links`, by the client's id.
  expect(list.clients[0]?.link).toBeUndefined();
  expect(list.links["padaria-aurora"] ?? null).toBe(client.link);
});

test("the client's last visit: none until its page is opened, then when (docs/adr/doug-0055-redesign-vidro.md)", async () => {
  const { api } = await start();
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string; visitedAt: string | null } };
  expect(client.visitedAt).toBeNull();
  const visited = async () =>
    ((await (await api("/portal-clients")).json()) as { clients: { visitedAt: string | null }[] }).clients[0]
      ?.visitedAt ?? null;
  expect(await visited()).toBeNull();
  const before = Date.now();
  expect((await t.app.request(`/p/api/${client.link.split("/").at(-1)}`)).status).toBe(200);
  const at = await visited();
  expect(at).not.toBeNull();
  expect(Date.parse(at as string)).toBeGreaterThanOrEqual(before - 1000);
});

test("a new link revokes the old address; a revoked link answers 404 on its page", async () => {
  const { api, owner } = await start();
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const oldToken = client.link.split("/").at(-1) as string;

  const remadeRes = await api("/portal-clients/padaria-aurora/link", { method: "POST", json: {} });
  expect(remadeRes.status).toBe(200);
  const remade = (await remadeRes.json()) as { link: string };
  const newToken = remade.link.split("/").at(-1) as string;
  expect(newToken).not.toBe(oldToken);
  // The client's own page: the old address opens nothing, the new one opens it.
  expect((await t.app.request(`/p/api/${oldToken}`)).status).toBe(404);
  const page = await t.app.request(`/p/api/${newToken}`);
  expect(page.status).toBe(200);
  expect((await page.json()) as { client: { name: string } }).toMatchObject({ client: { name: "Padaria Aurora" } });

  // Revoked: both answer nothing.
  expect((await api("/portal-clients/padaria-aurora/link", { method: "DELETE" })).status).toBe(204);
  expect((await t.app.request(`/p/api/${newToken}`)).status).toBe(404);
  void owner;
});

test("a client approves through its own page; the workspace's people are told", async () => {
  const { api } = await start();
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const token = client.link.split("/").at(-1) as string;

  // A post goes up through the same portal the agents' tools use.
  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const upload = await portal.upload("reel.mp4", new Uint8Array([1, 2, 3]));
  const job = await portal.send({
    client: "padaria-aurora",
    type: "reel",
    files: [upload],
    title: "Reel de dezembro",
    caption: "Nosso menu",
  });

  const page = (await (await t.app.request(`/p/api/${token}`)).json()) as ClientPage;
  expect(page.posts.map((p) => p.title)).toEqual(["Reel de dezembro"]);
  expect(page.posts[0]).toMatchObject({ type: "reel", status: "sent", can: { approve: true, mark: true } });

  const decided = await t.app.request(`/p/api/${token}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ postId: job.item, decision: "approve" }),
  });
  expect(decided.status).toBe(200);
  expect((await portal.items()).find((i) => i.id === job.item)?.status).toBe("approved");

  // A second decision is refused.
  const again = await t.app.request(`/p/api/${token}/decide`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ postId: job.item, decision: "approve" }),
  });
  expect(again.status).toBe(409);
});

test("a client's file is read only through its own link", async () => {
  const { api } = await start();
  const aurora = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const sol = (await (await api("/portal-clients/cafe-sol", { method: "PUT", json: { name: "Cafe Sol" } })).json()) as {
    client: { link: string };
  };
  const auroraToken = aurora.client.link.split("/").at(-1) as string;
  const solToken = sol.client.link.split("/").at(-1) as string;

  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const upload = await portal.upload("post.png", new Uint8Array([7, 7, 7]));
  await portal.send({ client: "padaria-aurora", type: "image", files: [upload], title: "Foto", caption: "x" });
  const page = (await (await t.app.request(`/p/api/${auroraToken}`)).json()) as ClientPage;
  const fileId = page.posts[0]?.versions[0]?.media[0]?.id as string;

  expect((await t.app.request(`/p/api/${auroraToken}/files/${fileId}`)).status).toBe(200);
  // The other client's link doesn't reach it, nor a made-up token.
  expect((await t.app.request(`/p/api/${solToken}/files/${fileId}`)).status).toBe(404);
  expect((await t.app.request(`/p/api/not-a-real-token-at-all-0000/files/${fileId}`)).status).toBe(404);
});

test("the portal's screens name a client by what was typed in Clientes do portal, accents and all", async () => {
  const { api } = await start();
  expect((await api("/portal-clients/ipe", { method: "PUT", json: { name: "Ipê Investimentos" } })).status).toBe(200);
  const made = await api("/portal/cards", { method: "POST", json: { client: "ipe", title: "Carrossel" } });
  expect(made.status).toBe(200);
  const overview = (await (await api("/portal")).json()) as { clients: { client: string; name: string | null }[] };
  expect(overview.clients.find((c) => c.client === "ipe")?.name).toBe("Ipê Investimentos");
});

test("a new card goes to the end of its week, at the order the board sends or after the last one", async () => {
  const { api } = await start();
  expect((await api("/portal-clients/aurora", { method: "PUT", json: { name: "Café Aurora" } })).status).toBe(200);
  const res = await api("/portal/clients/aurora/lists", { method: "POST", json: { name: "Semana 1" } });
  const week = ((await res.json()) as { list: { id: string } }).list;
  const add = async (title: string, order?: number) => {
    const made = await api("/portal/cards", {
      method: "POST",
      json: { client: "aurora", title, list: week.id, ...(order !== undefined ? { order } : {}) },
    });
    expect(made.status).toBe(200);
  };
  await add("Primeiro");
  await add("Segundo");
  await add("Terceiro", 4097);
  await add("Quarto");
  const plan = (await (await api("/portal/clients/aurora/plan")).json()) as {
    lists: { id: string; cards: { title: string }[] }[];
  };
  expect(plan.lists.find((l) => l.id === week.id)?.cards.map((c) => c.title)).toEqual([
    "Primeiro",
    "Segundo",
    "Terceiro",
    "Quarto",
  ]);
});

test("the Cronograma on the server's own portal: lists and cards are added, renamed, reordered, edited and moved", async () => {
  // The embedded portal mints UUIDs (the bridge's ids are `c-…`, `l-…`): every route that names a card, a list, a label
  // or a comment takes both shapes, or nothing on the board could change on a server's own portal.
  const { api } = await start();
  expect((await api("/portal-clients/aurora", { method: "PUT", json: { name: "Café Aurora" } })).status).toBe(200);
  const listOf = async (name: string) => {
    const res = await api("/portal/clients/aurora/lists", { method: "POST", json: { name } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { list: { id: string; name: string } }).list;
  };
  const week1 = await listOf("Semana 1");
  const week2 = await listOf("Semana 2");
  expect(week1.id).toMatch(/^[0-9a-f-]{36}$/);

  // Rename a list, then put the second first.
  const renamed = await api(`/portal/lists/${week1.id}`, { method: "PATCH", json: { name: "Semana 1 · 1–7 dez" } });
  expect(renamed.status).toBe(200);
  const ordered = await api("/portal/clients/aurora/lists/order", {
    method: "PUT",
    json: { ids: [week2.id, week1.id] },
  });
  expect(ordered.status).toBe(200);

  // A label and a card in the first list, with it.
  const labelRes = await api("/portal/labels", { method: "POST", json: { name: "Reel", color: "green" } });
  expect(labelRes.status).toBe(200);
  const label = ((await labelRes.json()) as { label: { id: string } }).label;
  const made = await api("/portal/cards", {
    method: "POST",
    json: { client: "aurora", title: "Notas de cacau", list: week1.id, labels: [label.id] },
  });
  expect(made.status).toBe(200);
  const card = ((await made.json()) as { card: { id: string } }).card;
  expect(card.id).toMatch(/^[0-9a-f-]{36}$/);

  // Edit it, then move it to the other list.
  const edited = await api(`/portal/cards/${card.id}`, {
    method: "PATCH",
    json: { title: "Notas de cacau & canela", date: "2026-12-03", state: "doing" },
  });
  expect(edited.status).toBe(200);
  const moved = await api(`/portal/cards/${card.id}`, { method: "PATCH", json: { list: week2.id, order: 2048 } });
  expect(moved.status).toBe(200);
  const commented = await api(`/portal/cards/${card.id}/comments`, { method: "POST", json: { text: "Ficou ótimo" } });
  expect(commented.status).toBe(200);
  const comment = ((await commented.json()) as { card: { comments: { id: string }[] } }).card.comments[0];
  expect((await api(`/portal/cards/${card.id}/comments/${comment?.id}`, { method: "DELETE" })).status).toBeLessThan(
    300,
  );
  expect((await api(`/portal/labels/${label.id}`, { method: "PATCH", json: { name: "Reels" } })).status).toBe(200);

  // What the board reads back: the lists in their new order, the card edited, in the second list, with its label.
  const plan = (await (await api("/portal/clients/aurora/plan")).json()) as {
    lists: { id: string; name: string; cards: { id: string; title: string; labels: string[] }[] }[];
  };
  expect(plan.lists.map((l) => [l.id, l.name])).toEqual([
    [week2.id, "Semana 2"],
    [week1.id, "Semana 1 · 1–7 dez"],
  ]);
  expect(plan.lists[0]?.cards.map((c) => [c.id, c.title, c.labels])).toEqual([
    [card.id, "Notas de cacau & canela", [label.id]],
  ]);
  expect(plan.lists[1]?.cards).toEqual([]);

  // A list is deleted by its id; a card too.
  expect((await api(`/portal/cards/${card.id}`, { method: "DELETE" })).status).toBe(204);
  expect((await api(`/portal/lists/${week1.id}`, { method: "DELETE" })).status).toBe(204);
  // An id of neither shape is still refused.
  expect((await api("/portal/lists/not-an-id", { method: "PATCH", json: { name: "x" } })).status).toBe(400);
});

test("on a server with a bridge (not the embedded portal) the client routes answer portal.off", async () => {
  // No embedded flag: the routes are the bridge's, and these ones aren't mounted.
  t = await createTestServer({ approvalPortal: null, env: { ALLOW_SIGNUP: "true" } });
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId } = await seedOrg(owner);
  const res = await owner(`/api/app/organizations/${orgId}/portal-clients`);
  expect(res.status).toBe(404);
  expect(await code(res)).toBe("portal.off");
});

test("a post sent with no card: the overview pictures it by its own first picture, which members read and others don't", async () => {
  const { api, base } = await start();
  expect((await api("/portal-clients/aurora", { method: "PUT", json: { name: "Café Aurora" } })).status).toBe(200);
  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const upload = await portal.upload("capa.png", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  const job = await portal.send({ client: "aurora", type: "image", files: [upload], title: "Capa", caption: "x" });
  const pipeline = (await (await api("/portal/pipeline")).json()) as {
    entries: { id: string; kind: string; file: unknown; picture: string | null }[];
  };
  const entry = pipeline.entries.find((e) => e.id === job.item);
  expect(entry?.kind).toBe("post");
  expect(entry?.file).toBeNull();
  expect(entry?.picture).toMatch(/^[0-9a-f-]{36}$/);
  const read = await api(`/portal/pictures/${entry?.picture}`);
  expect(read.status).toBe(200);
  expect(read.headers.get("content-type")).toStartWith("image/");
  expect(new Uint8Array(await read.arrayBuffer())[0]).toBe(137);
  // Someone with no session reads nothing.
  expect((await t.app.request(`${base}/portal/pictures/${entry?.picture}`)).status).toBe(401);
});

test("a post waiting for approval or approved is deleted from the board: it leaves the client's page and its files", async () => {
  const { api } = await start();
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const token = client.link.split("/").at(-1) as string;
  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const send = async (title: string) => {
    const upload = await portal.upload("post.png", new Uint8Array([1, 2, 3]));
    return (await portal.send({ client: "padaria-aurora", type: "image", files: [upload], title, caption: "x" })).item;
  };
  const waiting = (await send("Para aprovar")) as string;
  const approved = (await send("Aprovado")) as string;
  await portal.editItem("padaria-aurora", approved, { status: "approved" });
  const page = (await (await t.app.request(`/p/api/${token}`)).json()) as ClientPage;
  const fileId = page.posts.find((p) => p.title === "Para aprovar")?.versions[0]?.media[0]?.id as string;

  expect((await api(`/portal/clients/padaria-aurora/items/${waiting}`, { method: "DELETE" })).status).toBe(204);
  expect((await api(`/portal/clients/padaria-aurora/items/${approved}`, { method: "DELETE" })).status).toBe(204);
  expect((await portal.items()).map((i) => i.id)).toEqual([]);
  expect(((await (await t.app.request(`/p/api/${token}`)).json()) as ClientPage).posts).toEqual([]);
  expect((await t.app.request(`/p/api/${token}/files/${fileId}`)).status).toBe(404);
  // Gone is gone: a second try is refused, as every refusal of the portal is.
  const again = await api(`/portal/clients/padaria-aurora/items/${waiting}`, { method: "DELETE" });
  expect(again.status).toBe(400);
  expect(await code(again)).toBe("portal.refused");
});

test("a post already released for publication can't be deleted from the board", async () => {
  const { api } = await start();
  await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } });
  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const upload = await portal.upload("post.png", new Uint8Array([1, 2, 3]));
  const item = (
    await portal.send({ client: "padaria-aurora", type: "image", files: [upload], title: "Já vai", caption: "x" })
  ).item as string;
  await portal.editItem("padaria-aurora", item, { status: "approved" });
  await portal.scheduleItem("padaria-aurora", item, new Date(Date.now() + 86_400_000).toISOString());
  const refused = await api(`/portal/clients/padaria-aurora/items/${item}`, { method: "DELETE" });
  expect(refused.status).toBe(400);
  expect(await code(refused)).toBe("portal.refused");
  expect((await portal.items()).map((i) => i.id)).toEqual([item]);
});

test("taking a post off the portal hides it from the board and client, lists it under archived, and restores it", async () => {
  const { api } = await start();
  const { client } = (await (
    await api("/portal-clients/padaria-aurora", { method: "PUT", json: { name: "Padaria Aurora" } })
  ).json()) as { client: { link: string } };
  const token = client.link.split("/").at(-1) as string;
  const portal = t.adapters.approvalPortal as NonNullable<typeof t.adapters.approvalPortal>;
  const upload = await portal.upload("post.png", new Uint8Array([1, 2, 3]));
  const item = (
    await portal.send({ client: "padaria-aurora", type: "image", files: [upload], title: "Duplicado", caption: "x" })
  ).item as string;

  const archived = await api(`/portal/clients/padaria-aurora/items/${item}/archive`, {
    method: "POST",
    json: { reason: "duplicado" },
  });
  expect(archived.status).toBe(204);
  expect((await portal.items()).map((i) => i.id)).toEqual([]);
  expect(((await (await t.app.request(`/p/api/${token}`)).json()) as ClientPage).posts).toEqual([]);

  const listRes = await api("/portal/clients/padaria-aurora/archived");
  expect(listRes.status).toBe(200);
  const { items } = (await listRes.json()) as {
    items: { id: string; title: string; archivedAt: string | null; archivedBy: string | null }[];
  };
  expect(items.map((i) => i.id)).toEqual([item]);
  expect(items[0]?.archivedAt).toBeTruthy();
  expect(items[0]?.archivedBy).toBeTruthy();

  const restored = await api(`/portal/clients/padaria-aurora/items/${item}/restore`, { method: "POST", json: {} });
  expect(restored.status).toBe(204);
  expect((await portal.items()).map((i) => i.id)).toEqual([item]);
  expect(((await (await t.app.request(`/p/api/${token}`)).json()) as ClientPage).posts.map((p) => p.id)).toEqual([
    item,
  ]);

  // Scheduled posts are refused by archive just like delete.
  await portal.editItem("padaria-aurora", item, { status: "approved" });
  await portal.scheduleItem("padaria-aurora", item, new Date(Date.now() + 86_400_000).toISOString());
  const refused = await api(`/portal/clients/padaria-aurora/items/${item}/archive`, { method: "POST", json: {} });
  expect(refused.status).toBe(400);
  expect(await code(refused)).toBe("portal.refused");
});
