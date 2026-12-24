import { afterEach, expect, test } from "bun:test";
import { eq, schema, sql } from "@dougbot/db";
import {
  type MeetingDeps,
  sanitizeMeetingDisplayName,
  sanitizeMeetingParticipantName,
  saveMissingTranscripts,
} from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture | undefined;
afterEach(async () => {
  await f?.close();
  f = undefined;
});

async function pending() {
  f = await setup();
  const { db, keyWrapper, pubsub, org, general, agent, artifactDeps } = f;
  let at = Date.now();
  const deps: MeetingDeps = {
    db,
    bridge: null,
    keyWrapper,
    keyWrappers: [keyWrapper],
    pubsub,
    artifacts: artifactDeps,
    now: () => new Date(at),
  };
  const insert = async (n: number) => {
    const rows = await db
      .insert(schema.meetingSessions)
      .values(
        Array.from({ length: n }, (_, i) => ({
          id: crypto.randomUUID(),
          orgId: org.id,
          channelId: general.id,
          agentId: agent.id,
          platform: "computer",
          urlHash: crypto.randomUUID(),
          urlCiphertext: "",
          urlWrappedDataKey: "",
          urlKekId: "",
          urlLabel: "Gravação",
          title: `Plano ${i}`,
          status: "ended" as const,
          sessionCode: "abc123",
          endedAt: new Date(at),
          finalizedAt: new Date(at),
        })),
      )
      .returning();
    await db.insert(schema.meetingSegments).values(
      rows.map((row) => ({
        id: crypto.randomUUID(),
        orgId: org.id,
        sessionId: row.id,
        seq: 1,
        kind: "speech" as const,
        speakerName: "Ana",
        text: "Aprovamos a entrega.",
        startMs: 0,
        endMs: 500,
      })),
    );
    return rows;
  };
  const files = () =>
    db.select({ id: schema.artifacts.id }).from(schema.artifacts).where(eq(schema.artifacts.orgId, org.id));
  const sessions = () => db.select().from(schema.meetingSessions).where(eq(schema.meetingSessions.orgId, org.id));
  return {
    deps,
    db,
    insert,
    sessions,
    files,
    objects: f.platformBlobs.objects,
    advance: (ms: number) => {
      at += ms;
    },
  };
}

test("44be014209: racing workers retry a missing transcript only once per meeting", async () => {
  const { deps, insert, files, sessions } = await pending();
  for (const n of [2, 3, 5]) {
    await insert(2);
    const counts = await Promise.all(Array.from({ length: n }, () => saveMissingTranscripts(deps)));
    const ids = (await sessions()).map((s) => s.transcriptArtifactId);
    expect(ids.sort()).toEqual((await files()).map((a) => a.id).sort());
    expect(new Set(ids).size).toBe(ids.length);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(await saveMissingTranscripts(deps)).toBe(0);
  }
});

test("44be014209: a busy worker never blocks older transcripts, and expired work is recoverable", async () => {
  const { deps, db, insert, files, sessions, advance } = await pending();
  const [first] = await insert(1);
  if (!first) throw Error("missing session");
  advance(1000);
  await insert(20);
  await db
    .update(schema.meetingSessions)
    .set({ leaseOwner: "saving", leaseExpiresAt: new Date(Date.now() + 60_000) })
    .where(sql`${schema.meetingSessions.id}<>${first.id}`);
  expect(await saveMissingTranscripts(deps)).toBe(1);
  const rows = await sessions();
  expect(rows.find((s) => s.id === first.id)?.transcriptArtifactId).toBeTruthy();
  expect(rows.filter((s) => s.transcriptArtifactId)).toHaveLength(1);
  advance(70_000);
  expect(await saveMissingTranscripts(deps)).toBe(20);
  expect(await files()).toHaveLength(21);
  expect(await saveMissingTranscripts(deps)).toBe(0);
});

test("687497144c bfc2c4b195: names from meeting participants and the bot are safe before the JSON write", async () => {
  const { db } = await pending();
  for (const [limit, clean] of [
    [48, sanitizeMeetingDisplayName],
    [80, sanitizeMeetingParticipantName],
  ] as const) {
    for (const ch of ["🍏", "𠮷", "𝕔"]) {
      for (const d of [-2, -1, 0, 1]) {
        const name = "b".repeat(limit + d) + ch;
        const got = clean(name);
        await db.execute(sql`select ${JSON.stringify({ name: got })}::jsonb`);
        expect(got).toBe(name.slice(0, d === -1 ? limit - 1 : limit));
        expect(clean(got)).toBe(got);
      }
    }
    expect(clean("Jo\u0000\ud800ão")).toBe("João");
  }
});

test("44be014209: a failed transcript link rolls back the file and spaces out retries until recovery", async () => {
  const { deps, db, insert, sessions, files, objects, advance } = await pending();
  await insert(1);
  const now = () => deps.now?.().getTime() ?? 0;
  await db.execute(sql`alter table meeting_sessions add constraint unavailable check (transcript_artifact_id is null)`);
  for (const delay of [60, 120, 240, 480, 960, 1920, 3600, 3600]) {
    expect(await saveMissingTranscripts(deps)).toBe(0);
    const [session] = await sessions();
    expect(session?.leaseExpiresAt?.getTime()).toBe(now() + delay * 1000);
    expect(session?.transcriptArtifactId).toBeNull();
    expect(await files()).toHaveLength(0);
    expect(objects.size).toBe(0);
    advance(delay * 1000 - 1);
    expect(await saveMissingTranscripts(deps)).toBe(0);
    expect((await sessions())[0]?.leaseOwner).toBe(session?.leaseOwner);
    advance(1);
  }
  await db.execute(sql`alter table meeting_sessions drop constraint unavailable`);
  expect(await saveMissingTranscripts(deps)).toBe(1);
  expect(await files()).toHaveLength(1);
  expect((await sessions())[0]).toMatchObject({
    leaseOwner: null,
    leaseExpiresAt: null,
    transcriptArtifactId: (await files())[0]?.id,
  });
});

test("44be014209: suspended and closing workspaces neither claim nor save a missing transcript", async () => {
  const { deps, db, insert, sessions, files } = await pending();
  const [meeting] = await insert(1);
  if (!meeting) throw Error("missing session");
  const set = (standing: "active" | "suspended", deletionDueAt: Date | null) =>
    db.update(schema.organizations).set({ standing, deletionDueAt }).where(eq(schema.organizations.id, meeting.orgId));
  for (const [state, due] of [
    ["suspended", null],
    ["active", new Date()],
  ] as const) {
    await set(state, due);
    expect(await saveMissingTranscripts(deps)).toBe(0);
    expect((await sessions())[0]?.leaseOwner).toBeNull();
    expect(await files()).toHaveLength(0);
  }
  await set("active", null);
  expect(await saveMissingTranscripts(deps)).toBe(1);
});
