import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type AgentMailAdapter,
  createAgentMailRelayClient,
  createMemoryBlobStore,
  type MailAccountRef,
  type MailAdapters,
  type MailConnector,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { agentMailRelayCredentials, createAgentMailConnector, createRelayedAgentMailAdapter } from "@dougbot/engine";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

/**
 * "An agent sends through the relay and gets a Mailbox error while the relay is up": each cause reproduced between two
 * real servers, the relay's (its own domain, serving the relay) and an installation without a domain, bridged through
 * `fetch` as in `agent-mail-relay.test.ts`. Each test sends from the agent's mailbox and expects it to go out.
 */

const DOMAIN = "mail.relay.test";
const SECRET = "s".repeat(40);
const RELAY_URL = "https://relay.test/api/agent-mail-relay/v1";

let relay: TestServer | null = null;
let client: TestServer | null = null;
afterEach(async () => {
  await client?.close();
  await relay?.close();
  client = null;
  relay = null;
});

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
  const server = await createTestServer({
    env: { AGENT_MAIL_DOMAIN: DOMAIN, AGENT_MAIL_SECRET: SECRET, AGENT_MAIL_RELAY_SERVE: "on" },
    mail: { composio: null, imap: null, agentMail },
  });
  connector = createAgentMailConnector({ db: server.db, blobs, email: server.email, domain: DOMAIN });
  return server;
}

async function startClient(r: TestServer) {
  const mail: MailAdapters = { composio: null, imap: null };
  const server = await createTestServer({ mail });
  /** `unauthorizedOnce`: the next call to a path ending so is answered 401 before it reaches the relay. */
  const net: { unauthorizedOnce: string | null } = { unauthorizedOnce: null };
  const fetchRelay = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (net.unauthorizedOnce && url.pathname.endsWith(net.unauthorizedOnce)) {
      net.unauthorizedOnce = null;
      return Response.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });
    }
    return r.app.request(url.pathname + url.search, init);
  }) as typeof fetch;
  const credentials = agentMailRelayCredentials(server.db, () => [server.adapters.keyWrapper], RELAY_URL);
  /** One process's adapter, as each process of the server makes its own at its start. */
  const adapterOf = () =>
    createRelayedAgentMailAdapter({
      db: server.db,
      blobs: server.platformBlobs,
      client: createAgentMailRelayClient({
        url: RELAY_URL,
        credentials,
        publicUrl: "http://127.0.0.1:3000",
        fetch: fetchRelay,
      }),
    });
  const adapter = adapterOf();
  mail.agentMail = adapter;
  return { server, adapter, adapterOf, net };
}

/** The installation's owner makes the agent's mailbox in the app; its account row. */
async function mailbox(c: Awaited<ReturnType<typeof startClient>>) {
  const b = browser(c.server);
  await signUp(b, "owner@install.example");
  const { orgId, agentId } = await seedOrg(b);
  const made = (await (await b(`/api/app/organizations/${orgId}/agents/${agentId}/mailbox`, { json: {} })).json()) as {
    mailbox: { address: string } | null;
  };
  const address = made.mailbox?.address ?? "";
  const [account] = await c.server.db
    .select()
    .from(schema.mailAccounts)
    .where(eq(schema.mailAccounts.address, address));
  return { address, account: account as unknown as MailAccountRef & { id: string } };
}

const hello = { to: ["ana@client.example"], cc: [], bcc: [], subject: "Hello", text: "Hi Ana" };

describe("an agent's send through the relay, with the relay up", () => {
  let r: TestServer;
  let c: Awaited<ReturnType<typeof startClient>>;
  beforeEach(async () => {
    r = await startRelay();
    relay = r;
    c = await startClient(r);
    client = c.server;
  });

  test("from a process that hasn't asked the relay yet (a worker, a restart)", async () => {
    const { address, account } = await mailbox(c);
    const worker = c.adapterOf();
    const box = await worker.connector.open(account);
    await box.send(hello);
    expect(r.email.sent.at(-1)).toMatchObject({ from: `"Dev" <${address}>`, subject: "Hello" });
  });

  test("from an agent whose name has angle brackets", async () => {
    const { address, account } = await mailbox(c);
    await c.server.db
      .update(schema.mailAccounts)
      .set({ label: "Suporte <Loja>" })
      .where(eq(schema.mailAccounts.id, account.id));
    const box = await c.adapter.connector.open(account);
    await box.send(hello);
    expect(r.email.sent.at(-1)).toMatchObject({ from: `"Suporte Loja" <${address}>`, subject: "Hello" });
  });

  test("after one 401 that doesn't come back, the address is still this server's", async () => {
    const { address, account } = await mailbox(c);
    const box = await c.adapter.connector.open(account);
    c.net.unauthorizedOnce = "/send";
    await box.send(hello);
    expect(r.email.sent.at(-1)).toMatchObject({ from: `"Dev" <${address}>`, subject: "Hello" });
    expect(await r.db.select().from(schema.agentMailRelayInstallations)).toHaveLength(1);
    expect(await c.adapter.reconcile()).toEqual({ released: [], claimed: [], conflicts: [] });
  });
});
