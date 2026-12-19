import { afterEach, expect, test } from "bun:test";
import { createFakeEmailSender, createMemoryBlobStore, type MailSummary } from "@dougbot/adapters";
import { eq, schema, sql } from "@dougbot/db";
import {
  createAgentMailAdapter,
  createAgentMailbox,
  createRoutine,
  pollMailWatches,
  storeAgentMailMessage,
} from "../src";
import { giveMail, imapAccount, type MailFixture, mailSetup } from "./mail-fixtures";

let m: MailFixture;
afterEach(async () => {
  await m?.f.close();
  m = undefined as never;
});

const mail = (id: string): MailSummary => ({
  id,
  from: { address: "a@b.com" },
  to: [],
  cc: [],
  subject: "Hello",
  date: new Date().toISOString(),
  snippet: `snippet of ${id}`,
  unread: true,
  hasAttachments: false,
});

/** The next insert into routine_runs fails once, the way a dropped connection or a deadlock would. */
async function failNextRunInsert(x: MailFixture) {
  // A sequence, because nextval survives the rollback that the failure causes.
  await x.f.db.execute(sql`create sequence fail_once_seq`);
  await x.f.db.execute(sql`
    create or replace function fail_once_fn() returns trigger language plpgsql as $$
    begin
      if nextval('fail_once_seq') = 1 then
        raise exception 'transient failure (test)';
      end if;
      return new;
    end $$`);
  await x.f.db.execute(sql`
    create trigger fail_once_trg before insert on routine_runs
    for each row execute function fail_once_fn()`);
}

test("a mail whose run failed to queue is delivered on the next check, not lost", async () => {
  m = await mailSetup();
  const account = await imapAccount(m);
  await giveMail(m, account.id, "read");
  const routine = await createRoutine({ db: m.f.db, pubsub: m.f.pubsub, mail: m.mail }, m.f.owner.id, m.f.org.id, {
    agentId: m.f.agent.id,
    prompt: "Triage new support mail",
    target: { type: "dm" },
    trigger: { type: "email", accountId: account.id, folder: "INBOX", filter: {} },
  });
  const { poller } = m;
  const poll = async () => {
    await m.f.db.update(schema.mailWatches).set({ lastCheckedAt: new Date(Date.now() - 3600_000) });
    return pollMailWatches(m.deps, { intervalMs: 60_000 });
  };
  const runs = () => m.f.db.select().from(schema.routineRuns).where(eq(schema.routineRuns.routineId, routine.id));

  expect(await poll()).toEqual({ checked: 1, fired: 0, failed: 0 });

  poller.deliver("INBOX", mail("n1"));
  await failNextRunInsert(m);
  // The first check fails while queueing the run.
  expect(await poll()).toMatchObject({ checked: 1, failed: 1 });
  expect(await runs()).toHaveLength(0);

  // The next check must still hand the mail to the routine.
  expect(await poll()).toEqual({ checked: 1, fired: 1, failed: 0 });
  const rows = await runs();
  expect(rows).toHaveLength(1);
  expect((rows[0]?.event as { messages: { id: string }[] } | undefined)?.messages.map((x) => x.id)).toEqual(["n1"]);
});

test("a message to an agent's own address whose news failed to go out is told when it is delivered again", async () => {
  m = await mailSetup();
  const blobs = createMemoryBlobStore();
  m.mail.agentMail = createAgentMailAdapter({
    db: m.f.db,
    blobs,
    email: createFakeEmailSender({ delivers: true }),
    domain: "agents.example.com",
    secret: "k".repeat(40),
  });
  const deps = { ...m.deps, routines: { db: m.f.db, pubsub: m.f.pubsub, mail: m.mail } };
  const view = await createAgentMailbox(deps, m.f.owner.id, m.f.org.id, m.f.agent.id, {
    local: "vendas",
    routine: { name: "New mail" },
  });
  const message = {
    to: view.mailbox?.address ?? "",
    delivery: "d1",
    body: new TextEncoder().encode(
      "From: Ana <ana@client.example>\r\nSubject: Quote\r\nMessage-ID: <q1@client.example>\r\n\r\nHow much?\r\n",
    ),
  };
  const deliver = () => storeAgentMailMessage({ db: m.f.db, blobs }, message);

  await failNextRunInsert(m);
  await expect(deliver()).rejects.toThrow();
  // The Worker (or the relay's queue) hands the same delivery again: one message kept, and the agent told once.
  expect(await deliver()).toMatchObject({ outcome: "duplicate", fired: 1 });
  expect(await deliver()).toMatchObject({ outcome: "duplicate", fired: 0 });
  expect(await m.f.db.select().from(schema.agentMailMessages)).toHaveLength(1);
  expect(await m.f.db.select().from(schema.routineRuns)).toHaveLength(1);
});
