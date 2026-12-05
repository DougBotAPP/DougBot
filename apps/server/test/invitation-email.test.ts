import { afterEach, expect, test } from "bun:test";
import { EmailError } from "@dougbot/adapters";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(() => t.close());

async function owner(options: Parameters<typeof createTestServer>[0]) {
  t = await createTestServer(options);
  const ana = browser(t);
  await signUp(ana, "owner@example.com");
  const { orgId } = await seedOrg(ana);
  return (path: string, init?: Parameters<typeof ana>[1]) => ana(`/api/app/organizations/${orgId}${path}`, init);
}

type Batch = { results: { email: string; invitationId: string; url: string; delivery?: string }[] };

test("an invitation whose email the mail server refuses says so, when it is sent, sent again and listed", async () => {
  const api = await owner({ workers: true });
  const send = t.email.send;
  t.email.send = async () => {
    throw new EmailError("SMTP send failed: 535 Authentication failed", false, 535);
  };
  const batch = (await (await api("/invitations/batch", { json: { emails: ["bia@example.com"] } })).json()) as Batch;
  const [out] = batch.results;
  expect(out?.delivery).toBe("failed");
  // The link is there to hand over instead.
  expect(out?.url).toContain("/invite/");
  const resent = await api(`/invitations/${out?.invitationId}/resend`, { json: {} });
  expect(await resent.json()).toMatchObject({ delivery: "failed" });
  const listed = async () =>
    ((await (await api("/invitations/all")).json()) as { invitations: { delivery?: string }[] }).invitations[0];
  expect((await listed())?.delivery).toBe("failed");
  const pending = (await (await api("/invitations")).json()) as { invitations: { delivery?: string }[] };
  expect(pending.invitations[0]?.delivery).toBe("failed");

  // Once the server takes it, it reads as sent.
  t.email.send = send;
  const again = await api(`/invitations/${out?.invitationId}/resend`, { json: {} });
  expect(await again.json()).toMatchObject({ delivery: "sent" });
  expect((await listed())?.delivery).toBe("sent");
});

test("an email still being tried reads as not out, and one with no answer yet as on its way", async () => {
  const api = await owner({});
  t.email.send = async () => {
    throw new EmailError("SMTP send failed: connect ECONNREFUSED", true);
  };
  const batch = (await (await api("/invitations/batch", { json: { emails: ["bia@example.com"] } })).json()) as Batch;
  expect(batch.results[0]?.delivery).toBe("sending");
  await t.drain();
  const all = (await (await api("/invitations/all")).json()) as { invitations: { delivery?: string }[] };
  expect(all.invitations[0]?.delivery).toBe("retrying");
});

test("a server that sends no email says nothing about delivery", async () => {
  const api = await owner({ emailDelivers: false, workers: true });
  const batch = (await (await api("/invitations/batch", { json: { emails: ["bia@example.com"] } })).json()) as Batch;
  expect(batch.results[0]).not.toHaveProperty("delivery");
  const all = (await (await api("/invitations/all")).json()) as { invitations: object[] };
  expect(all.invitations[0]).not.toHaveProperty("delivery");
});
