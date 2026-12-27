/** Manual, read-only snapshot replay. The live web check uses only public project homepages. */
import assert from "node:assert/strict";
import { createPostgresBlobStore } from "@dougbot/adapters";
import { rowsOf, sql } from "@dougbot/db";
import { createTestDatabase } from "@dougbot/db/testing";
import { correctionFeedback } from "../src/context/feedback";
import { createIssueToolSource } from "../src/issue-tools";
import { type LabeledPair, labeledPairs, labelJudgmentTruths, TUNABLE, validatedBar } from "../src/jev-tuning";
import { readWaves, scheduleReads } from "../src/read-plan";
import { createBlobStoreResolver } from "../src/storage";
import { previousThreadRun } from "../src/thread-previous-run";
import { recurringGroup } from "../src/tool-loading";
import { deferrableGroups } from "../src/tools/directory";
import { toolKind } from "../src/tools/run-policy";
import { verifyDelivery } from "../src/verify-delivery";
import { createWebToolSource } from "../src/web-tools";

const snapshot = JSON.parse(await Bun.stdin.text());
const pairs: LabeledPair[] = snapshot.pairs;
assert(pairs?.length && snapshot.runs?.length && snapshot.steps?.length && snapshot.files?.length);
const policy = TUNABLE.tool_groups;
assert(policy);
const current = snapshot.threshold?.codeBar === policy.codeBar ? Number(snapshot.threshold.bar) : policy.codeBar;
const checked = validatedBar(policy, current, pairs);
assert(checked.suggestion.labeled > 0 && checked.suggestion.labeled < pairs.length);
assert(Math.abs(checked.to - current) <= 0.051);
const recent = pairs.slice(checked.suggestion.labeled);
const { costFalseYes, costFalseNo } = policy;
const cost = (bar: number) =>
  recent.reduce((sum, { p, truth }) => sum + (p >= bar === truth ? 0 : truth ? costFalseNo : costFalseYes), 0);
assert(cost(checked.to) <= cost(current));
console.log({
  current,
  currentCost: cost(current),
  selectedCost: cost(checked.to),
  evaluations: pairs.length,
  training: checked.suggestion.labeled,
  validation: pairs.length - checked.suggestion.labeled,
  selected: checked.to,
});
const { db, close } = await createTestDatabase();
try {
  // Project only recorded metadata onto temporary tables, scoped to this process.
  for (const [name, fields, rows] of [
    [
      "agent_runs",
      "id uuid, org_id uuid, channel_id uuid, agent_id uuid, trigger_message_id uuid, thread_root_id uuid, reply_in_thread boolean, status text, created_at timestamptz, updated_at timestamptz, finished_at timestamptz, transcript jsonb,topic text",
      snapshot.runs,
    ],
    [
      "jev_judgments",
      "id uuid, org_id uuid, run_id uuid, kind text, created_at timestamptz, answers jsonb, error text, evidence text[], subject_id uuid, truth jsonb, truth_at timestamptz",
      snapshot.acks ?? [],
    ],
    [
      "votes",
      "org_id uuid,item_id uuid,agent_id uuid,message_id uuid,channel_id uuid,run_id uuid,person text,reaction text,created_by_kind text,deleted_at timestamptz",
      snapshot.votes ?? [],
    ],
    ["agent_run_steps", "org_id uuid,run_id uuid,seq int,kind text,data jsonb", snapshot.steps],
    [
      "conversation_sessions",
      "id uuid,org_id uuid,channel_id uuid,started_at timestamptz,held_run_ids jsonb",
      snapshot.sessions ?? [],
    ],
    [
      "artifacts",
      "id uuid,org_id uuid,current_version int,deleted_at timestamptz,size bigint,first_char text",
      snapshot.files,
    ],
  ] as const) {
    await db.execute(
      sql`create temporary table ${sql.raw(name)} as select * from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(${sql.raw(fields)})`,
    );
  }
  await db.execute(
    sql`create temporary table artifact_versions as select id as artifact_id,org_id,current_version as version,size,first_char as blob_key from artifacts`,
  );
  const labeled = await labelJudgmentTruths(db);
  const acks = await labeledPairs(db, "quick_ack");
  console.log({ labeled, acknowledgments: acks.length });
  // Check vote attribution on human-authored memories. Only the engine knows which ones are corrections.
  await db.execute(
    sql`create temporary view messages as select distinct org_id,message_id as id,channel_id,run_id as agent_run_id,agent_id as author_agent_id,deleted_at from votes`,
  );
  await db.execute(
    sql`create temporary view context_items as select distinct org_id,item_id as id,agent_id,person as created_by_id,created_by_kind from votes`,
  );
  await db.execute(sql`create temporary view context_usage as select distinct org_id,item_id,run_id from votes`);
  await db.execute(
    sql`create temporary view message_reactions as select distinct org_id,message_id,person as user_id,reaction from votes`,
  );
  const batches = rowsOf<{ org_id: string; agent_id: string; channel_id: string; ids: string[] }>(
    await db.execute(
      sql`select org_id,agent_id,channel_id,json_agg(distinct item_id) as ids from votes group by 1,2,3`,
    ),
  );
  let scored = 0;
  for (const batch of batches) {
    const scores = await correctionFeedback(db, batch.org_id, batch.agent_id, batch.channel_id, batch.ids);
    assert.equal(scores.size, batch.ids.length);
    assert([...scores.values()].every((value) => Math.abs(value) < 0.02));
    scored += scores.size;
  }
  console.log({ scored });
  let verified = 0,
    deleted = 0;
  for (const file of snapshot.files) {
    const operation = verifyDelivery(db, file.org_id, [{ id: file.id, version: file.current_version }]);
    if (file.deleted_at) {
      await assert.rejects(operation, /no longer available/);
      deleted++;
    } else {
      await operation;
      verified++;
    }
  }
  assert(verified > 0);
  console.log({ verified, deleted });
  const runs = rowsOf<Parameters<typeof previousThreadRun>[1] & { topic: string | null }>(
    await db.execute(sql`
    select id,topic,org_id as "orgId",agent_id as "agentId",channel_id as "channelId",thread_root_id as "threadRootId",
    trigger_message_id as "triggerMessageId",reply_in_thread as "replyInThread",created_at as "createdAt"
    from agent_runs order by created_at desc`),
  );
  const first = runs[0];
  assert(first);
  const ctx = { ...first, db, runId: first.id };
  const blobs = createBlobStoreResolver({ db, platform: createPostgresBlobStore(db), keyWrappers: [] });
  const groups = deferrableGroups(await createIssueToolSource({ db, blobs }).tools(ctx));

  let histories = 0,
    matched = 0;
  for (const row of runs) {
    const previous = await previousThreadRun(
      db,
      { ...row, createdAt: new Date(row.createdAt) },
      { history: true, model: false },
    );
    if (!previous?.successes?.length) continue;
    histories++;
    if (row.topic && recurringGroup(row.topic, previous.successes, groups, [])) matched++;
  }
  assert(histories);
  console.log({ histories, matched });
  const web = (await createWebToolSource().tools(ctx)).find((t) => t.name === "web_fetch");
  assert(web);
  const other = runs.find((r) => r.orgId === first.orgId && r.agentId !== first.agentId);
  assert(other, "Need two agents in one workspace");
  const otherContext = { ...other, db, runId: other.id };
  for (const url of [
    "https://cdn.jsdelivr.net/npm/react@19.2.0/README.md",
    "https://unpkg.com/react@19.2.0/README.md",
    "https://dougbot.app/",
  ]) {
    const results = await Promise.all([web.execute({ url }, ctx), web.execute({ url }, otherContext)]);
    assert(results.every((output) => !output.isError));
    const reused = results.some((output) => output.data?.kept);
    console.log({ host: new URL(url).hostname, reused });
    if (url.includes("dougbot.app")) assert(!reused);
  }
  const urls = [
    "https://dougbot.app/",
    "https://agentes.chat/",
    "https://appubot.com/",
    "https://tucano.chat/",
    "https://openbot.run/",
  ];
  const waves = readWaves(
    urls.map((url) => ({ id: url, tool: web.name, read: toolKind(web).kind === "read", dependsOn: [] })),
  );
  assert.equal(waves[0]?.length, urls.length);
  const started = performance.now();
  const outputs = await scheduleReads(
    urls,
    3,
    (url) => new URL(url).hostname,
    (url) => Promise.all([web.execute({ url }, ctx), web.execute({ url }, ctx)]),
  );
  for (const [i, url] of urls.entries()) {
    const output = outputs[i]?.[0];
    assert(output && !output.isError, `Failed GET ${url}`);
    assert.equal(outputs[i]?.[1]?.content, output.content);
    assert.equal(outputs[i]?.[1]?.data?.kept, true);
  }
  console.log({
    elapsedMs: Math.round(performance.now() - started),
    pages: urls.length,
    shared: outputs.flat().filter((o) => o.data?.kept).length,
  });
} finally {
  await close();
}
