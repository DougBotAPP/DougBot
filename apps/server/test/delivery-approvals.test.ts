import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  type Browser,
  browser,
  createTestServer,
  joinByInvitation,
  ORIGIN,
  seedOrg,
  signUp,
  type TestServer,
} from "./harness";

let t: TestServer;
beforeEach(async () => {
  t = await createTestServer();
});
afterEach(() => t.close());

const png = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n, n, n]);
// A PDF keeps versions (a picture a person sends is a snapshot).
const pdf = (n: number) => new TextEncoder().encode(`%PDF-1.4\n%${n}\n%%EOF\n`);

function upload(b: Browser, path: string, fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return t.app.request(path, { method: "POST", headers: { cookie: b.cookie(), origin: ORIGIN }, body: form });
}

interface Kit {
  conversation: string | null;
  items: { artifactId: string; version: number; latest: number; fileName: string | null; approvedBy: { id: string } }[];
}

test("only approved versions go in a conversation's kit, in delivery order, and only for its readers", async () => {
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, channelId } = await seedOrg(owner);
  const base = `/api/app/organizations/${orgId}`;
  const api = (path: string, init?: Parameters<typeof owner>[1]) => owner(`${base}${path}`, init);

  const first = await upload(owner, `${base}/artifacts/files`, {
    file: new File([pdf(1)], "proposta.pdf", { type: "application/pdf" }),
    channelId,
  });
  expect(first.status).toBe(201);
  const logo = (await first.json()) as { id: string };
  const second = await upload(owner, `${base}/artifacts/${logo.id}/files`, {
    file: new File([pdf(2)], "proposta.pdf", { type: "application/pdf" }),
  });
  expect(second.status).toBeLessThan(300);
  const capa = (await (
    await upload(owner, `${base}/artifacts/files`, {
      file: new File([png(3)], "capa.png", { type: "image/png" }),
      channelId,
    })
  ).json()) as { id: string };

  // Nothing approved: an empty kit.
  const empty = (await (await api(`/channels/${channelId}/approved-deliveries`)).json()) as Kit;
  expect(empty.items).toEqual([]);

  // Approve v2 of the logo, then the cover, then v1 of the logo; approving again changes nothing.
  expect((await api(`/artifacts/${logo.id}/approvals/2`, { method: "PUT", json: {} })).status).toBe(200);
  expect((await api(`/artifacts/${capa.id}/approvals/1`, { method: "PUT", json: {} })).status).toBe(200);
  const both = await api(`/artifacts/${logo.id}/approvals/1`, { method: "PUT", json: {} });
  expect(((await both.json()) as { approvals: { version: number }[] }).approvals.map((a) => a.version)).toEqual([1, 2]);
  expect((await api(`/artifacts/${logo.id}/approvals/1`, { method: "PUT", json: {} })).status).toBe(200);
  // A version that isn't there can't be approved.
  expect((await api(`/artifacts/${logo.id}/approvals/9`, { method: "PUT", json: {} })).status).toBe(404);

  const kit = (await (await api(`/channels/${channelId}/approved-deliveries`)).json()) as Kit;
  // Delivery order: logo v1, logo v2, then the cover.
  expect(kit.items.map((i) => [i.artifactId, i.version])).toEqual([
    [logo.id, 1],
    [logo.id, 2],
    [capa.id, 1],
  ]);
  expect(kit.items[0]?.latest).toBe(2);
  expect(kit.items[0]?.fileName).toBe("proposta.pdf");

  // A download named by the app: only the copy's name, made safe; the stored file keeps its own.
  const named = await owner(
    `${base}/artifacts/${logo.id}/file?version=2&name=${encodeURIComponent("../Proposta: Acme v2.pdf")}`,
  );
  expect(named.status).toBe(200);
  const disposition = named.headers.get("content-disposition") ?? "";
  expect(disposition).toContain(`filename*=UTF-8''${encodeURIComponent("Proposta Acme v2.pdf")}`);
  expect(disposition).not.toContain("/");
  const again = (await (await api(`/channels/${channelId}/approved-deliveries`)).json()) as Kit;
  expect(again.items[0]?.fileName).toBe("proposta.pdf");

  // Taking an approval back leaves it out.
  expect((await api(`/artifacts/${logo.id}/approvals/1`, { method: "DELETE", json: {} })).status).toBe(200);
  const after = (await (await api(`/channels/${channelId}/approved-deliveries`)).json()) as Kit;
  expect(after.items.map((i) => i.version)).toEqual([2, 1]);

  // Someone who doesn't read a private room neither lists its kit nor approves its files.
  const room = (await (await api("/channels", { json: { name: "squad", visibility: "private" } })).json()) as {
    id: string;
  };
  const secret = (await (
    await upload(owner, `${base}/artifacts/files`, {
      file: new File([png(4)], "segredo.png", { type: "image/png" }),
      channelId: room.id,
    })
  ).json()) as { id: string };
  const ana = await joinByInvitation(t, owner, orgId, "ana@example.com");
  expect([403, 404]).toContain((await ana(`${base}/channels/${room.id}/approved-deliveries`)).status);
  expect((await ana(`${base}/artifacts/${secret.id}/approvals/1`, { method: "PUT", json: {} })).status).toBe(404);

  // A file in the trash leaves the kit.
  expect((await api(`/artifacts/${capa.id}`, { method: "DELETE" })).status).toBeLessThan(300);
  const trashed = (await (await api(`/channels/${channelId}/approved-deliveries`)).json()) as Kit;
  expect(trashed.items.map((i) => i.artifactId)).toEqual([logo.id]);
});
