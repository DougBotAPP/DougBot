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
  /** One server process's adapter (each process makes its own at start). */
  const adapterOf = () =>
    createRelayedAgentMailAdapter({
      db: m.f.db,
      blobs,
      client: createAgentMailRelayClient({
        url: sim.url,
        credentials,
        publicUrl: "http://127.0.0.1:3000",
        timeoutMs: options.timeoutMs ?? 2_000,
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
  return { adapter, adapterOf, credentials, accountId, address, call, account, ctx };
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
