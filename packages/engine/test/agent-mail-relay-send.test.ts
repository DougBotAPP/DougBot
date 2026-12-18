import { afterEach, describe, expect, test } from "bun:test";
import {
  createAgentMailRelayClient,
  createFakeEmailSender,
  createMemoryBlobStore,
  type MailAccountRef,
} from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import { type RelaySim, startRelaySim } from "../../adapters/test/agent-mail-relay-sim";
import {
  agentMailRelayCredentials,
  createAgentMailAdapter,
  createAgentMailbox,
  createRelayedAgentMailAdapter,
  openMailProvider,
} from "../src";
import { giveMail, type MailFixture, mailSetup, runContext } from "./mail-fixtures";

/**
 * An agent's mailbox on DougBot's mail relay, sending through the mail tools to a relay on a local port
 * (`startRelaySim`): the real relay client, the engine's relayed adapter and the Tool Gateway, the relay's side
 * simulated.
 */

let m: MailFixture;
let sim: RelaySim;
afterEach(async () => {
  sim?.stop();
  await m?.f.close();
  m = undefined as never;
});

async function setupRelay(options: { timeoutMs?: number; imap?: boolean; sends?: boolean } = {}) {
  m = await mailSetup(options.imap === false ? { composio: false, imap: false } : {});
  sim = startRelaySim({ domain: "relay.test" });
  if (options.sends === false) sim.sends = false;
  const blobs = createMemoryBlobStore();
  const credentials = agentMailRelayCredentials(m.f.db, () => m.deps.keyWrappers, sim.url);
  /** The network to the relay and the adapters' clock. */
  const net = { offline: false, now: Date.now() };
  const relayFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (net.offline) throw new TypeError("fetch failed: network unreachable");
    return fetch(input, init);
  }) as typeof fetch;
  /** One server process's adapter (each process makes its own at start). */
  const adapterOf = () =>
    createRelayedAgentMailAdapter({
      db: m.f.db,
      blobs,
      now: () => net.now,
      client: createAgentMailRelayClient({
        url: sim.url,
        credentials,
        publicUrl: "http://127.0.0.1:3000",
        timeoutMs: options.timeoutMs ?? 2_000,
        fetch: relayFetch,
      }),
    });
  const adapter = adapterOf();
  m.mail.agentMail = adapter;
  const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
  const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { local: "doug" });
  const accountId = view.mailbox?.accountId ?? "";
  const address = view.mailbox?.address ?? "";
  await giveMail(m, accountId, "read_write", { sendWithoutAsking: true, allowedRecipients: ["ana@acme.com"] });
  const ctx = await runContext(m.f);
  let n = 0;
  /** One tool call, as the model makes it: a new tool_use id each time. */
  const call = async (name: string, input: Record<string, unknown>) => {
    const out = await m.tools.invoke(ctx, { toolUseId: `toolu_${++n}`, name, input });
    if (out.type !== "result") throw new Error(`expected a result, got ${out.type}`);
    return out.output;
  };
  const account = async () => {
    const [row] = await m.f.db.select().from(schema.mailAccounts).where(eq(schema.mailAccounts.id, accountId));
    return row as unknown as MailAccountRef;
  };
  return { adapter, adapterOf, credentials, net, accountId, address, call, account, ctx };
}

const quote = { to: ["ana@acme.com"], subject: "Orçamento", body: "Segue o orçamento." };

describe("a send the relay took but answered too late", () => {
  test("the agent's retry after the timeout is the same email at the relay, sent once", async () => {
    const r = await setupRelay({ timeoutMs: 150 });
    sim.sendDelayMs = 600;
    const first = await r.call("mail_dougacme_send", quote);
    expect(first.isError).toBe(true);
    expect(first.content).toContain("temporary; you may retry later");
    // The relay did send it: it only answered after the client gave up.
    expect(sim.delivered).toHaveLength(1);

    // The model does what the error says: it calls the tool again, with the same message.
    sim.sendDelayMs = 0;
    const again = await r.call("mail_dougacme_send", quote);
    expect(again.isError).toBeFalsy();
    expect(sim.sendCalls).toBe(2);
    expect(sim.delivered).toHaveLength(1);
  });

  test("a different email in the same run is its own send", async () => {
    const r = await setupRelay();
    expect((await r.call("mail_dougacme_send", quote)).isError).toBeFalsy();
    expect((await r.call("mail_dougacme_send", { ...quote, body: "Outro texto." })).isError).toBeFalsy();
    expect(sim.delivered).toHaveLength(2);
    expect(new Set(sim.delivered.map((d) => d.key)).size).toBe(2);
  });
});

describe("on the relay, a send that can't go out says so in the relay's words", () => {
  test("the relay says it doesn't send now: no word of MILLIONSEND_API_KEY or SMTP_URL, and it is temporary", async () => {
    const r = await setupRelay({ sends: false });
    expect(r.adapter.sends).toBe(false);
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.isError).toBe(true);
    expect(out.content).not.toContain("MILLIONSEND_API_KEY");
    expect(out.content).not.toContain("SMTP_URL");
    expect(out.content).toContain("mail relay");
    expect(out.content).toContain("temporary; you may retry later");
    expect(sim.sendCalls).toBe(0);
  });

  test("with a domain of its own and no sender, it still says what a person sets up", async () => {
    m = await mailSetup();
    const blobs = createMemoryBlobStore();
    const email = createFakeEmailSender({ delivers: false });
    m.mail.agentMail = createAgentMailAdapter({
      db: m.f.db,
      blobs,
      email,
      domain: "agents.example.com",
      secret: "k".repeat(40),
    });
    const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
    const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, { local: "doug" });
    const box = await openMailProvider(m.deps, m.f.org.id, view.mailbox?.accountId ?? "");
    const refused = await box
      .send({ to: ["ana@acme.com"], cc: [], bcc: [], subject: "x", text: "x" })
      .catch((e: Error) => e);
    expect((refused as Error).message).toContain("MILLIONSEND_API_KEY or SMTP_URL");
    expect(email.sent).toHaveLength(0);
  });
});

describe("with the relay on, an agent's send goes out", () => {
  test("a process whose adapter hasn't asked the relay yet (a worker, or just restarted) sends", async () => {
    const r = await setupRelay();
    // Another process of the same server: same database and credentials (the relay's last info saved, sends: true),
    // its own adapter, made at its start. The agent's run lands here before anything in it asked the relay.
    const [row] = await m.f.db.select().from(schema.instanceAgentMailRelay);
    expect(row).toMatchObject({ domain: "relay.test", sends: true });
    m.mail.agentMail = r.adapterOf();
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).not.toContain("Mailbox error");
    expect(sim.delivered).toHaveLength(1);
  });

  test("a process whose first look at the relay failed, with no answer kept, sends once it is back", async () => {
    const r = await setupRelay();
    // No answer kept (as right after this server registered again), and the relay out of reach at the first tick.
    await m.f.db.update(schema.instanceAgentMailRelay).set({ domain: "", sends: false });
    const worker = r.adapterOf();
    m.mail.agentMail = worker;
    r.net.offline = true;
    // The workers' tick: reconcile (which asks `ready`), then the inbox; both fail quietly or are retried later.
    expect(await worker.reconcile()).toEqual({ released: [], claimed: [], conflicts: [] });
    // The relay is back a minute later; the next reconcile is 6 hours away and the inbox sync never asks `ready`.
    r.net.offline = false;
    r.net.now += 60_000;
    await worker.syncInbox();
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).not.toContain("Mailbox error");
    expect(sim.delivered).toHaveLength(1);
  });

  test("with IMAP off and no Composio, the agent still has its own mailbox's tools", async () => {
    const r = await setupRelay({ imap: false });
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).not.toContain("Unknown tool");
    expect(sim.delivered).toHaveLength(1);
  });

  test("an agent whose name has angle brackets sends as its address", async () => {
    const r = await setupRelay();
    await m.f.db
      .update(schema.mailAccounts)
      .set({ label: "Suporte <Loja>" })
      .where(eq(schema.mailAccounts.id, r.accountId));
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).not.toContain("Mailbox error");
    expect(sim.delivered).toHaveLength(1);
    expect(sim.delivered[0]?.fromAddress).toBe(r.address);
    expect(sim.delivered[0]?.fromName).toBe("Suporte Loja");
  });

  test("a 401 that doesn't come back on a send leaves the agent's address its own", async () => {
    const r = await setupRelay();
    sim.failAuth = 1;
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).not.toContain("this address isn't this server's");
    expect(sim.delivered).toHaveLength(1);
    expect(sim.registrations).toHaveLength(1);
  });

  test("an installation the relay cut off says so, whether or not this process heard from the relay before", async () => {
    const r = await setupRelay();
    sim.blocked = true;
    const out = await r.call("mail_dougacme_send", quote);
    expect(out.content).toContain("This installation is cut off from DougBot's mail relay");
    expect(out.content).not.toContain("temporary");

    // A process just started with no answer kept: its first look at the relay is refused.
    await m.f.db.update(schema.instanceAgentMailRelay).set({ domain: "", sends: false });
    m.mail.agentMail = r.adapterOf();
    const fresh = await r.call("mail_dougacme_send", quote);
    expect(fresh.content).toContain("This installation is cut off from DougBot's mail relay");
    expect(fresh.content).not.toContain("temporary");
    expect(sim.delivered).toHaveLength(0);
  });
});
