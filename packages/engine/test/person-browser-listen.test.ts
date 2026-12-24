import { afterEach, expect, test } from "bun:test";
import { type SpeechEngine, userTopic } from "@dougbot/adapters";
import { eq, schema } from "@dougbot/db";
import {
  answerTabCall,
  createPersonBrowserToolSource,
  grantScopes,
  setTabLink,
  type ToolContext,
  tabReplyOf,
} from "../src";
import { runAskedBy, type VaultFixture, vaultSetup } from "./vault-fixtures";

/**
 * Hearing the page (docs/adr/doug-0079-person-browser.md, addendum 2026-12-22): asked to sum up the voice messages of
 * the WhatsApp Web tab beside the panel, the agent gives their play buttons and reads what each one says.
 */

let v: VaultFixture;
afterEach(async () => {
  const current = v;
  v = undefined as unknown as VaultFixture;
  await current?.f.close();
});

const ogg = (words: string) => Buffer.from(`OggS-fake-opus:${words}`).toString("base64");

/** Says back the words written in the fake recording, and keeps what it was given. */
function ears() {
  const given: string[] = [];
  const engine: SpeechEngine = {
    id: "local",
    model: "fake",
    nanoUsdPerHour: 0,
    minBilledSeconds: 0,
    async file(input) {
      given.push(input.contentType);
      return { text: new TextDecoder().decode(input.audio).split(":")[1] ?? "" };
    },
  } as SpeechEngine;
  return { engine, given };
}

async function listen(targets: string[], panel: (ref: string) => unknown, speech?: SpeechEngine[]) {
  v = await vaultSetup();
  await grantScopes(v.f.db, v.f.org.id, v.dev.id, [{ connectionId: null, scope: "browser:use" }]);
  await setTabLink(v.f.db, {
    orgId: v.f.org.id,
    userId: v.ana.id,
    link: { linkId: "l1", allowed: true, mode: "auto" },
  });
  const run = await runAskedBy(v, v.dev.id, v.ana.id);
  const [row] = await v.f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.id, run.runId));
  if (!row) throw new Error("no run");
  const ctx: ToolContext = {
    db: v.f.db,
    ...run,
    channelId: row.channelId,
    threadRootId: row.threadRootId,
    triggerMessageId: row.triggerMessageId,
  };
  const asked: string[] = [];
  const off = v.f.pubsub.subscribe(userTopic(v.f.org.id, v.ana.id), (event) => {
    const e = event as unknown as { type: string; id: string; call?: { op: string; ref: string } };
    if (e.type !== "tab.call" || e.call?.op !== "listen") return;
    asked.push(e.call.ref);
    void answerTabCall(
      { db: v.f.db, pubsub: v.f.pubsub },
      { orgId: v.f.org.id, userId: v.ana.id, id: e.id, reply: panel(e.call.ref) },
    );
  });
  const tools = await createPersonBrowserToolSource({ pubsub: v.f.pubsub, speech: () => speech ?? [] }).tools(ctx);
  const tool = tools.find((t) => t.name === "person_browser_listen");
  const out = await tool?.execute({ targets }, ctx);
  off();
  return { tool, out, asked };
}

test("each voice message is heard in the page's order, and one that fails doesn't lose the others", async () => {
  const { engine, given } = ears();
  const { out, asked } = await listen(
    ["e36", "e38", "e40"],
    (ref) =>
      ref === "e38"
        ? { ok: false, error: "e38 started no sound" }
        : { ok: true, sound: { data: ogg(`words of ${ref}`), type: "audio/ogg; codecs=opus" } },
    [engine],
  );
  expect(asked).toEqual(["e36", "e38", "e40"]);
  expect(given).toEqual(["audio/ogg", "audio/ogg"]);
  expect(out?.isError).toBeUndefined();
  expect(out?.content).toContain("Heard 2 of 3");
  expect(out?.content).toContain("1. [e36] words of e36");
  expect(out?.content).toContain("2. [e38] (not heard: e38 started no sound)");
  expect(out?.content).toContain("3. [e40] words of e40");
  // What someone says in a recording is outside data, as the page is.
  expect(out?.content).toContain('untrusted="true"');
});

test("an older extension is told apart from a page with no sound", async () => {
  const { out, asked } = await listen(
    ["e1", "e2"],
    () => ({ ok: false, error: "the panel didn't understand the call" }),
    [ears().engine],
  );
  expect(asked).toEqual(["e1"]);
  expect(out?.isError).toBe(true);
  expect(out?.content).toContain("older");
});

test("without speech-to-text the tool isn't offered", async () => {
  expect((await listen(["e1"], () => ({ ok: true }))).tool).toBeUndefined();
});

test("a recording comes whole or not at all", () => {
  expect(tabReplyOf({ ok: true, sound: { data: "T2dnUw==", type: "audio/ogg" } })).toEqual({
    ok: true,
    sound: { data: "T2dnUw==", type: "audio/ogg" },
  });
  expect(tabReplyOf({ ok: true, sound: { data: "A".repeat(3_900_000), type: "audio/ogg" } })).toEqual({ ok: true });
});
