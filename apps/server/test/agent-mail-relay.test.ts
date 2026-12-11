import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AGENT_MAIL_HEADERS,
  type AgentMailAdapter,
  createAgentMailRelayClient,
  createMemoryBlobStore,
  type MailAccountRef,
  type MailAdapters,
  type MailConnector,
  signAgentMail,
} from "@dougbot/adapters";
import { agentMailModeOf, agentMailRelayServing } from "@dougbot/config";
import { and, eq, isNull, schema } from "@dougbot/db";
import {
  agentMailPartTaken,
  agentMailRelayCredentials,
  agentMailRelayRawKey,
  createAgentMailConnector,
  createOrganization,
  createRelayedAgentMailAdapter,
  purgeExpiredRelayInbox,
  setAgentMailRelayInstallationBlocked,
} from "@dougbot/engine";
import { type Browser, browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * DougBot's mail relay (docs/adr/doug-0134-agent-mailbox.md, addendum 2026-12-11): two servers, one with its own agent
 * mail domain that runs the relay, and one without, whose agents get their addresses there. The installation reaches
 * the relay only through `fetch`, bridged here to the relay's app.
 */

const DOMAIN = "mail.relay.test";
const SECRET = "s".repeat(40);
const RELAY_URL = "https://relay.test/api/agent-mail-relay/v1";

const enc = (s: string) => new TextEncoder().encode(s);

/** A message as the Email Worker posts it, signed with the relay server's secret. */
function workerPost(relay: TestServer, to: string, mime: string, delivery = crypto.randomUUID()) {
  const body = enc(mime);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return relay.app.request("/api/webhooks/agent-mail", {
    method: "POST",
    headers: {
      [AGENT_MAIL_HEADERS.timestamp]: timestamp,
      [AGENT_MAIL_HEADERS.delivery]: delivery,
      [AGENT_MAIL_HEADERS.to]: to,
      [AGENT_MAIL_HEADERS.from]: "ana@client.example",
      [AGENT_MAIL_HEADERS.signature]: signAgentMail(SECRET, timestamp, delivery, to, body),
    },
    body,
  });
}

const plain = (to: string, subject: string, text = "Can you send the quote?") =>
  [
    'From: "Ana" <ana@client.example>',
    `To: ${to}`,
    `Subject: ${subject}`,
    "Message-ID: <q1@client.example>",
    "Date: Thu, 10 Dec 2026 10:00:00 +0000",
    "",
    text,
  ].join("\r\n");

const withAttachment = (to: string, subject: string) =>
  [
    'From: "Ana" <ana@client.example>',
    `To: ${to}`,
    `Subject: ${subject}`,
    "Message-ID: <q2@client.example>",
    "Date: Thu, 10 Dec 2026 10:05:00 +0000",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "The brief is attached.",
    "--b1",
    'Content-Type: text/plain; name="brief.txt"',
    'Content-Disposition: attachment; filename="brief.txt"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from("rocket brief").toString("base64"),
    "--b1--",
    "",
  ].join("\r\n");

let relay: TestServer | null = null;
let client: TestServer | null = null;

afterEach(async () => {
  await client?.close();
  await relay?.close();
  client = null;
  relay = null;
});

/** The relay's server: its own domain and Worker secret, serving the relay. */
async function startRelay() {
  const blobs = createMemoryBlobStore();
  let connector: MailConnector | null = null;
  const agentMail: AgentMailAdapter = {
    mode: "direct",
    domain: DOMAIN,
    secret: SECRET,
    sends: true,
    blobs,
    connector: { open: (account: MailAccountRef) => (connector as MailConnector).open(account) },
  };
  const mail: MailAdapters = { composio: null, imap: null, agentMail };
  const server = await createTestServer({
    env: { AGENT_MAIL_DOMAIN: DOMAIN, AGENT_MAIL_SECRET: SECRET, AGENT_MAIL_RELAY_SERVE: "on" },
    mail,
  });
  connector = createAgentMailConnector({ db: server.db, blobs, email: server.email, domain: DOMAIN });
  return { server, blobs };
}

/** The installation: no domain of its own; its agents' mailboxes at the relay, reached through `fetch`. */
async function startClient(r: TestServer) {
  const mail: MailAdapters = { composio: null, imap: null };
  const server = await createTestServer({ mail });
  const net = { offline: false, now: Date.now() };
  const fetchRelay = (async (input: string | URL | Request, init?: RequestInit) => {
    if (net.offline) throw new TypeError("fetch failed: network unreachable");
    const url = new URL(input instanceof Request ? input.url : String(input));
    return r.app.request(url.pathname + url.search, init);
  }) as typeof fetch;
  const credentials = agentMailRelayCredentials(server.db, () => [server.adapters.keyWrapper], RELAY_URL);
  const relayClient = createAgentMailRelayClient({
    url: RELAY_URL,
    credentials,
    publicUrl: "http://127.0.0.1:3000",
    version: "test",
    fetch: fetchRelay,
  });
  const adapter = createRelayedAgentMailAdapter({
    db: server.db,
    blobs: server.platformBlobs,
    client: relayClient,
    now: () => net.now,
  });
  mail.agentMail = adapter;
  return { server, adapter, relayClient, credentials, net, fetchRelay };
}

async function ownerOf(t: TestServer, email: string): Promise<{ b: Browser; orgId: string; agentId: string }> {
  const b = browser(t);
  await signUp(b, email);
  const { orgId, agentId } = await seedOrg(b);
  return { b, orgId, agentId };
}

const mailboxPath = (orgId: string, agentId: string) => `/api/app/organizations/${orgId}/agents/${agentId}/mailbox`;

type View = {
  available: boolean;
  domain: string | null;
  sends: boolean;
  suggested: string | null;
  workspacePart: string | null;
  mailbox: { accountId: string; address: string; unread: number; routine: { id: string } | null } | null;
};

async function relayInstallation(r: TestServer) {
  const [row] = await r.db.select().from(schema.agentMailRelayInstallations).limit(1);
  return row;
}

describe("which way mailboxes go", () => {
  test("a domain of one's own goes direct; without one, the relay on another host; else off", () => {
    const base = { PUBLIC_URL: "https://acme.example", AGENT_MAIL_RELAY_URL: RELAY_URL };
    expect(agentMailModeOf({ ...base, AGENT_MAIL_DOMAIN: DOMAIN, AGENT_MAIL_SECRET: SECRET })).toBe("direct");
    expect(agentMailModeOf(base)).toBe("relay");
    expect(agentMailModeOf({ ...base, AGENT_MAIL_RELAY_URL: "off" })).toBe("off");
    // The relay's own server never relays to itself.
    expect(agentMailModeOf({ ...base, PUBLIC_URL: "https://relay.test" })).toBe("off");
    const serve = { AGENT_MAIL_DOMAIN: DOMAIN, AGENT_MAIL_SECRET: SECRET, WALLET_RELAY_SERVE: "off" as const };
    expect(agentMailRelayServing({ ...serve, AGENT_MAIL_RELAY_SERVE: "auto" })).toBe(false);
    expect(agentMailRelayServing({ ...serve, AGENT_MAIL_RELAY_SERVE: "auto", WALLET_RELAY_SERVE: "on" })).toBe(true);
    expect(agentMailRelayServing({ ...serve, AGENT_MAIL_RELAY_SERVE: "on" })).toBe(true);
    expect(agentMailRelayServing({ ...serve, AGENT_MAIL_RELAY_SERVE: "off", WALLET_RELAY_SERVE: "on" })).toBe(false);
    expect(agentMailRelayServing({ ...serve, AGENT_MAIL_SECRET: undefined, AGENT_MAIL_RELAY_SERVE: "on" })).toBe(false);
  });
});

describe("an installation without a domain", () => {
  let r: Awaited<ReturnType<typeof startRelay>>;
  let c: Awaited<ReturnType<typeof startClient>>;
  beforeEach(async () => {
    r = await startRelay();
    relay = r.server;
    c = await startClient(r.server);
    client = c.server;
  });

  test("registers on first use, calls with its secret, and is refused once cut off", async () => {
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    expect(await relayInstallation(r.server)).toBeUndefined();
    const view = (await (await b(mailboxPath(orgId, agentId))).json()) as View;
    expect(view).toMatchObject({ available: true, domain: DOMAIN, sends: true, workspacePart: "acme", mailbox: null });
    expect(view.suggested).toBe(`dev.acme@${DOMAIN}`);
    const installation = await relayInstallation(r.server);
    expect(installation?.publicUrl).toBe("http://127.0.0.1:3000");
    // Kept sealed with the installation's key, never in the clear, with the relay's answer beside it.
    const [kept] = await c.server.db.select().from(schema.instanceAgentMailRelay);
    expect(kept?.instanceId).toBe(installation?.id ?? "");
    expect(kept?.secret).not.toContain((await c.credentials.get())?.secret ?? "?");
    expect(kept).toMatchObject({ domain: DOMAIN, sends: true, relayUrl: RELAY_URL });
    // The relay keeps only the secret's hash.
    expect(installation?.secretHash).not.toBe((await c.credentials.get())?.secret);

    const wrong = await r.server.app.request("/api/agent-mail-relay/v1/info", {
      headers: { authorization: `Bearer ${installation?.id}.not-the-secret` },
    });
    expect(wrong.status).toBe(401);

    await setAgentMailRelayInstallationBlocked(r.server.db, installation?.id ?? "", true);
    const who = await c.credentials.get();
    const blocked = await r.server.app.request("/api/agent-mail-relay/v1/info", {
      headers: { authorization: `Bearer ${who?.instanceId}.${who?.secret}` },
    });
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("blocked");
    const refused = await b(mailboxPath(orgId, agentId), { json: {} });
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("agent_mail.relay_blocked");
    expect(await c.server.db.select().from(schema.mailAccounts)).toHaveLength(0);
  });

  test("no two installations or workspaces ever share a workspace part or an address", async () => {
    // The relay's own workspace "Acme" takes `acme` first.
    const own = await ownerOf(r.server, "owner@relay.example");
    const ownMade = (await (await own.b(mailboxPath(own.orgId, own.agentId), { json: {} })).json()) as View;
    expect(ownMade.mailbox?.address).toBe(`dev.acme@${DOMAIN}`);

    // The installation's "Acme" gets the next part, and so does a second installation's.
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const made = (await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View;
    expect(made.mailbox?.address).toBe(`dev.acme2@${DOMAIN}`);
    expect(await agentMailPartTaken(r.server.db, "acme2")).toBe(true);
    const [held] = await r.server.db
      .select()
      .from(schema.agentMailRelayAddresses)
      .where(isNull(schema.agentMailRelayAddresses.revokedAt));
    expect(held?.address).toBe(`dev.acme2@${DOMAIN}`);
    expect(held?.remoteOrgId).toBe(orgId);

    // The relay's next workspace of that name skips both.
    const [user] = await r.server.db.select({ id: schema.users.id }).from(schema.users).limit(1);
    const { organization: other } = await createOrganization(r.server.db, user?.id ?? "", { name: "Acme" });
    const key = (await (
      await own.b(`/api/app/organizations/${other.id}/credentials`, {
        json: { provider: "anthropic", label: "main", apiKey: "sk-ant-api-secret-1234" },
      })
    ).json()) as { id: string };
    const ops = (await (
      await own.b(`/api/app/organizations/${other.id}/agents`, {
        json: { name: "Ops", handle: "ops", model: "claude-sonnet-5-5", credentialId: key.id },
      })
    ).json()) as { id: string };
    const secondView = (await (await own.b(mailboxPath(other.id, ops.id))).json()) as View;
    expect(secondView.workspacePart).toBe("acme3");

    // An installation takes no address under another's part, nor one the relay's own workspace holds.
    const who = await c.credentials.get();
    const auth = { authorization: `Bearer ${who?.instanceId}.${who?.secret}`, "content-type": "application/json" };
    const foreign = await r.server.app.request("/api/agent-mail-relay/v1/addresses/claim", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ orgId, address: `ops.acme@${DOMAIN}` }),
    });
    expect(foreign.status).toBe(400);
    const otherDomain = await r.server.app.request("/api/agent-mail-relay/v1/addresses/claim", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ orgId, address: `ops.acme2@elsewhere.example` }),
    });
    expect(otherDomain.status).toBe(400);
    // Claiming its own address again is a no-op.
    const again = await r.server.app.request("/api/agent-mail-relay/v1/addresses/claim", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ orgId, address: `dev.acme2@${DOMAIN}` }),
    });
    expect(again.status).toBe(200);

    // A second agent of the installation asking for an address the relay's workspace holds can't: its part differs,
    // and the address it asks for is checked at the relay.
    const taken = await b(mailboxPath(orgId, agentId), { json: { local: "dev" } });
    expect(taken.status).toBe(409);
  });

  test("mail for its address waits at the relay, is taken by the installation, wakes the agent and leaves the relay", async () => {
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const made = (await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View;
    const address = made.mailbox?.address ?? "";
    expect(made.mailbox?.routine).not.toBeNull();
    const installation = await relayInstallation(r.server);

    // The Worker posts to the relay's server; no mailbox there has the address, the installation does.
    const delivery = crypto.randomUUID();
    const posted = await workerPost(r.server, address, withAttachment(address, "Rocket brief"), delivery);
    expect(posted.status).toBe(200);
    expect(await posted.json()).toMatchObject({ ok: true, outcome: "relayed" });
    // The same delivery again: kept once.
    const twice = await workerPost(r.server, address, withAttachment(address, "Rocket brief"), delivery);
    expect(await twice.json()).toMatchObject({ outcome: "duplicate" });
    // An address nobody holds bounces.
    expect((await workerPost(r.server, `nobody.acme@${DOMAIN}`, plain("x", "x"))).status).toBe(404);

    const [waiting] = await r.server.db.select().from(schema.agentMailRelayInbox);
    expect(waiting).toMatchObject({ address, installationId: installation?.id, deliveryId: delivery });
    expect(waiting?.rawKey).toBe(agentMailRelayRawKey(installation?.id ?? "", waiting?.id ?? ""));
    expect(await r.blobs.get(waiting?.rawKey ?? "")).not.toBeNull();

    // The installation's tick takes it: kept as the Worker's would be, the routine woken.
    const synced = await c.adapter.syncInbox();
    expect(synced).toMatchObject({ pulled: 1, stored: 1, failed: 0 });
    expect(synced.fired).toBe(1);
    const { messages: inbox } = (await (await b(`${mailboxPath(orgId, agentId)}/messages`)).json()) as {
      messages: { id: string; subject: string; attachments: { index: number; filename: string }[] }[];
    };
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ subject: "Rocket brief", attachments: [{ filename: "brief.txt" }] });
    const file = await b(
      `${mailboxPath(orgId, agentId)}/messages/${inbox[0]?.id}/attachments/${inbox[0]?.attachments[0]?.index}`,
    );
    expect(file.status).toBe(200);
    expect(await file.text()).toBe("rocket brief");

    // Taken: acknowledged at the relay, its source gone there, nothing more to list.
    const [after] = await r.server.db.select().from(schema.agentMailRelayInbox);
    expect(after?.ackedAt).not.toBeNull();
    expect(await r.blobs.get(after?.rawKey ?? "")).toBeNull();
    expect(await c.adapter.syncInbox()).toMatchObject({ pulled: 0, stored: 0 });
    // The relay's hourly purge drops the row.
    expect(await purgeExpiredRelayInbox({ db: r.server.db, blobs: r.blobs })).toBe(1);
    expect(await r.server.db.select().from(schema.agentMailRelayInbox)).toHaveLength(0);

    // A waiting `GET inbox` answers as soon as mail lands.
    const who = await c.credentials.get();
    const polling = r.server.app.request("/api/agent-mail-relay/v1/inbox?waitSeconds=5", {
      headers: { authorization: `Bearer ${who?.instanceId}.${who?.secret}` },
    });
    await Bun.sleep(20);
    const started = performance.now();
    expect((await workerPost(r.server, address, plain(address, "Second"))).status).toBe(200);
    const polled = await polling;
    expect(polled.headers.get("cache-control")).toBe("no-store");
    expect(((await polled.json()) as { messages: unknown[] }).messages).toHaveLength(1);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a full queue keeps the Worker trying, and mail never taken goes after 7 days", async () => {
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const address =
      ((await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View).mailbox?.address ?? "";
    const installation = await relayInstallation(r.server);
    expect((await workerPost(r.server, address, plain(address, "One"))).status).toBe(200);
    // As much waiting as an installation may hold (250 MB): the next one waits at the Worker.
    await r.server.db.insert(schema.agentMailRelayInbox).values({
      installationId: installation?.id ?? "",
      address,
      deliveryId: "big-one-0001",
      rawKey: "agent-mail-relay/x/big.eml",
      size: 250 * 1024 * 1024,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    expect((await workerPost(r.server, address, plain(address, "Two"))).status).toBe(503);
    await r.server.db
      .delete(schema.agentMailRelayInbox)
      .where(eq(schema.agentMailRelayInbox.deliveryId, "big-one-0001"));

    const [one] = await r.server.db.select().from(schema.agentMailRelayInbox);
    expect(await purgeExpiredRelayInbox({ db: r.server.db, blobs: r.blobs })).toBe(0);
    const later = new Date(Date.now() + 7 * 24 * 3600_000 + 60_000);
    expect(await purgeExpiredRelayInbox({ db: r.server.db, blobs: r.blobs, now: later })).toBe(1);
    expect(await r.server.db.select().from(schema.agentMailRelayInbox)).toHaveLength(0);
    expect(await r.blobs.get(one?.rawKey ?? "")).toBeNull();
  });

  test("a server that boots offline starts with mailboxes off and turns them on when the relay answers", async () => {
    c.net.offline = true;
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const off = (await (await b(mailboxPath(orgId, agentId))).json()) as View;
    expect(off).toMatchObject({ available: false, domain: null, mailbox: null });
    const create = await b(mailboxPath(orgId, agentId), { json: {} });
    expect(create.status).toBe(503);
    expect(((await create.json()) as { error: { code: string } }).error.code).toBe("agent_mail.relay_unreachable");
    expect(await relayInstallation(r.server)).toBeUndefined();

    // Back online: asked again once the pause after a failure is over, registered then.
    c.net.offline = false;
    c.net.now += 31_000;
    const on = (await (await b(mailboxPath(orgId, agentId))).json()) as View;
    expect(on).toMatchObject({ available: true, domain: DOMAIN, workspacePart: "acme" });
    const made = (await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View;
    expect(made.mailbox?.address).toBe(`dev.acme@${DOMAIN}`);

    // Offline again: the mailbox it has still shows, on the relay's last answer, and a fresh adapter reads it too.
    c.net.offline = true;
    c.net.now += 11 * 60_000;
    const still = (await (await b(mailboxPath(orgId, agentId))).json()) as View;
    expect(still).toMatchObject({ available: true, domain: DOMAIN, mailbox: { address: `dev.acme@${DOMAIN}` } });
    const rebooted = createRelayedAgentMailAdapter({
      db: c.server.db,
      blobs: c.server.platformBlobs,
      client: createAgentMailRelayClient({
        url: RELAY_URL,
        credentials: c.credentials,
        publicUrl: "http://127.0.0.1:3000",
        fetch: c.fetchRelay,
      }),
    });
    expect(await rebooted.ready?.()).toBe(true);
    expect(rebooted.domain).toBe(DOMAIN);
    expect(await rebooted.syncInbox().catch((e: unknown) => (e as Error).name)).toBe("AgentMailRelayUnreachableError");
  });

  test("replies go out through the relay as the installation's address only, within its limits", async () => {
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const address =
      ((await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View).mailbox?.address ?? "";
    expect((await workerPost(r.server, address, withAttachment(address, "Rocket brief"))).status).toBe(200);
    await c.adapter.syncInbox();
    const [account] = await c.server.db
      .select()
      .from(schema.mailAccounts)
      .where(eq(schema.mailAccounts.address, address));
    const [received] = await c.server.db.select().from(schema.agentMailMessages);
    const box = await c.adapter.connector.open(account as unknown as MailAccountRef);

    await box.send({
      to: ["ana@client.example"],
      cc: ["bob@client.example"],
      bcc: [],
      subject: "Hello",
      text: "Hi Ana",
    });
    const first = r.server.email.sent.at(-1);
    expect(first).toMatchObject({
      from: `"Dev" <${address}>`,
      to: ["ana@client.example"],
      cc: ["bob@client.example"],
      subject: "Hello",
      text: "Hi Ana",
    });
    expect(first?.idempotencyKey).toStartWith(`agent-mail-relay:${(await relayInstallation(r.server))?.id}:`);

    await box.send({
      to: ["ana@client.example"],
      cc: [],
      bcc: [],
      subject: "",
      text: "Here it is",
      inReplyTo: received?.id ?? "",
    });
    const reply = r.server.email.sent.at(-1);
    expect(reply?.subject).toBe("Re: Rocket brief");
    expect(reply?.headers?.["In-Reply-To"]).toBe("<q2@client.example>");

    await box.send({
      to: ["carol@partner.example"],
      cc: [],
      bcc: [],
      subject: "",
      text: "FYI",
      forwardOf: received?.id ?? "",
    });
    const forward = r.server.email.sent.at(-1);
    expect(forward?.subject).toBe("Fwd: Rocket brief");
    expect(forward?.attachments?.map((a) => [a.filename, new TextDecoder().decode(a.content)])).toEqual([
      ["brief.txt", "rocket brief"],
    ]);
    // Kept in Sent on the installation.
    const sent = await c.server.db
      .select()
      .from(schema.agentMailMessages)
      .where(
        and(eq(schema.agentMailMessages.accountId, account?.id ?? ""), eq(schema.agentMailMessages.folder, "sent")),
      );
    expect(sent).toHaveLength(3);

    // As someone else's address, or written another way: refused.
    const who = await c.credentials.get();
    const send = (fromAddress: string, extra: Record<string, unknown> = {}) =>
      r.server.app.request("/api/agent-mail-relay/v1/send", {
        method: "POST",
        headers: { authorization: `Bearer ${who?.instanceId}.${who?.secret}`, "content-type": "application/json" },
        body: JSON.stringify({
          fromAddress,
          to: ["ana@client.example"],
          subject: "x",
          text: "x",
          idempotencyKey: crypto.randomUUID(),
          ...extra,
        }),
      });
    const before = r.server.email.sent.length;
    expect((await send(`ceo.acme@${DOMAIN}`)).status).toBe(403);
    expect((await send(address.toUpperCase())).status).toBe(403);
    expect((await send(address, { headers: { "Reply-To": "evil@x.example" } })).status).toBe(400);
    expect((await send(address, { subject: "x\r\nBcc: evil@x.example" })).status).toBe(400);
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@client.example`);
    expect((await send(address, { to: many })).status).toBe(400);
    expect((await send(address, { to: many.slice(0, 15), cc: many.slice(15) })).status).toBe(400);
    expect(r.server.email.sent.length).toBe(before);

    // 25 a day per address: three went out above, the 23rd more is refused.
    for (let i = 0; i < 22; i++) expect((await send(address)).status).toBe(200);
    const over = await send(address);
    expect(over.status).toBe(429);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    // The agent's tool says it as a mail error, not a crash.
    const refused = await box
      .send({ to: ["ana@client.example"], cc: [], bcc: [], subject: "Again", text: "x" })
      .catch((e: unknown) => e as Error);
    expect((refused as Error).name).toBe("MailError");
    expect((refused as Error).message).toContain("Too many");
  });

  test("removing the mailbox lets the address go at the relay, and reconcile puts lost or stale claims right", async () => {
    const { b, orgId, agentId } = await ownerOf(c.server, "owner@install.example");
    const address =
      ((await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View).mailbox?.address ?? "";
    expect((await workerPost(r.server, address, plain(address, "Waiting"))).status).toBe(200);

    expect((await b(mailboxPath(orgId, agentId), { method: "DELETE" })).status).toBeLessThan(300);
    const [released] = await r.server.db
      .select()
      .from(schema.agentMailRelayAddresses)
      .where(eq(schema.agentMailRelayAddresses.address, address));
    expect(released?.revokedAt).not.toBeNull();
    // What waited for it is gone, and new mail for it bounces.
    expect(await r.server.db.select().from(schema.agentMailRelayInbox)).toHaveLength(0);
    expect((await workerPost(r.server, address, plain(address, "Late"))).status).toBe(404);

    // Made again: the relay lost its claim (restored from before it), and holds one the installation no longer has.
    const again = ((await (await b(mailboxPath(orgId, agentId), { json: {} })).json()) as View).mailbox?.address;
    expect(again).toBe(address);
    await r.server.db.delete(schema.agentMailRelayAddresses).where(eq(schema.agentMailRelayAddresses.address, address));
    const installation = await relayInstallation(r.server);
    await r.server.db.insert(schema.agentMailRelayAddresses).values({
      installationId: installation?.id ?? "",
      remoteOrgId: orgId,
      address: `old.acme@${DOMAIN}`,
    });
    const fixed = await c.adapter.reconcile();
    expect(fixed).toEqual({ released: [`old.acme@${DOMAIN}`], claimed: [address], conflicts: [] });
    const active = await r.server.db
      .select({ address: schema.agentMailRelayAddresses.address })
      .from(schema.agentMailRelayAddresses)
      .where(isNull(schema.agentMailRelayAddresses.revokedAt));
    expect(active.map((a) => a.address)).toEqual([address]);
    expect((await workerPost(r.server, address, plain(address, "Back"))).status).toBe(200);
  });
});
