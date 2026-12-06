import { afterEach, expect, test } from "bun:test";
import { rowsOf, sql } from "@dougbot/db";
import { insertMessageWithRuns, type NewMessage } from "../src/messages";
import { type Fixture, setup } from "./fixtures";

// A message is written by one statement whose parts each find what the message does (`insertMessageWithRuns`). A part
// that can find no row for a message is left out of its statement, so the database starts nothing for it on every call
// (docs/adr/doug-0141-built-in-database-keeps-its-statements.md). What each part does is held by the tests of each
// flow (mentions, questions, missions, threads, steering, resends); these hold which parts a message's statement has.

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** The statements kept so far that wrote a message (the tests' database keeps them, as the built-in one does). */
const kept = async () =>
  new Set(
    rowsOf<{ statement: string }>(
      await f.db.execute(sql`select statement from pg_prepared_statements where statement like 'with archived as (%'`),
    ).map((r) => r.statement),
  );

/** The statement that wrote this message. */
async function statementOf(input: Omit<NewMessage, "orgId" | "channelId">, startRuns: boolean) {
  const before = await kept();
  await insertMessageWithRuns(f.db, { orgId: f.org.id, channelId: f.general.id, ...input }, { startRuns });
  const added = [...(await kept())].filter((s) => !before.has(s));
  expect(added).toHaveLength(1);
  return added[0] as string;
}

test("a message's statement holds the parts that can find rows for it, and only those", async () => {
  f = await setup();
  const person = { type: "person", userId: f.owner.id } as const;

  // An agent's message in the channel: it reaches no run, answers no question and starts nothing.
  const agent = await statementOf(
    { author: { type: "agent", agentId: f.agent.id, runId: null, hop: 1, stretchId: null }, body: "Pronto." },
    false,
  );
  for (const table of ['"agent_questions"', '"missions"', '"agent_works"', '"message_client_ids"', '"threads"']) {
    expect(agent).not.toContain(table);
  }
  expect(agent).toContain("'message.posted'");

  // A person's message in the channel's timeline: it may answer a question and reach or start runs, never a
  // thread's mission, work or state.
  const root = await statementOf({ author: person, body: "Bom dia" }, true);
  expect(root).toContain('"agent_questions"');
  expect(root).toContain("waiting_input");
  for (const table of ['"missions"', '"agent_works"', '"message_client_ids"', '"threads"']) {
    expect(root).not.toContain(table);
  }

  // A reply in a thread, sent with the app's id: the thread's parts and the resend's claim too.
  const [first] = rowsOf<{ id: string }>(
    await f.db.execute(sql`select id from messages where org_id = ${f.org.id}::uuid and body = 'Bom dia'`),
  );
  const reply = await statementOf({ author: person, body: "Respondendo", threadId: first?.id, clientId: "c-1" }, true);
  for (const table of ['"agent_questions"', '"missions"', '"agent_works"', '"message_client_ids"', '"threads"']) {
    expect(reply).toContain(table);
  }

  // Naming someone brings in who is named.
  const named = await statementOf({ author: person, body: "@dev olha isso" }, true);
  expect(named).toContain("om.handle = any(");
  expect(root).not.toContain("om.handle = any(");
});
