import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pathTo } from "node:path";
import { createFakeMeetingBridge, createFakeVoiceOut, type GptLiveVoice, type SpeechEngine } from "@dougbot/adapters";
import { and, asc, eq, schema } from "@dougbot/db";
import { type ModelRequest, systemText } from "@dougbot/providers";
import type { FakeReply } from "@dougbot/providers/testing";
import {
  addChannelMember,
  bridgeToolsFor,
  classifyMeetingAsk,
  createChannel,
  createDashboard,
  createFileArtifact,
  createIssue,
  createMeetingGptLiveResolver,
  createMeetingToolSource,
  createMeteredMeetingVoiceOut,
  createOrganization,
  detectMeetingWake,
  drainOutbox,
  ensureRightHand,
  formatMeetingSpokenReply,
  formatTransparencyNotice,
  fromMeeting,
  fromOutside,
  getMeetingSessionView,
  grantScopes,
  insertMessage,
  isIncompleteUtterance,
  isMeetingBackchannel,
  isMeetingDismissal,
  isMeetingEcho,
  isMeetingPauseCue,
  leaveMeetingSession,
  listMeetingSessions,
  locksTurn,
  MEETING_LINES,
  type MeetingDeps,
  meetingAssistantIdle,
  meetingLanguage,
  meetingSettingsView,
  meetingVoiceInfo,
  onMeetingBargeIn,
  onMeetingSegment,
  pickMeetingLine,
  pollDueMeetingSessions,
  type RunAuthority,
  readMeetingSession,
  requestReset,
  resetWorkspace,
  runAuthorityById,
  type SpeechSettings,
  sealSecret,
  setWorkspacePause,
  silenceMeetingSession,
  speakInMeeting,
  startMeetingScreenShare,
  startMeetingSession,
  stopMeetingScreenShare,
  stopOrgActiveMeetings,
  type ToolContext,
  type ToolDefinition,
  type ToolSource,
  updateGuardrailPolicies,
  updateMeetingSettings,
  utteranceStopped,
} from "../src";
import { addApprovalRules } from "../src/approval-rules";
import { mayJoin } from "../src/dispatch";
import { addMember, type Fixture, setup } from "./fixtures";

/** The right hand as someone in an external call (docs/adr/doug-0238-meeting-live-assistant.md). */

let f: Fixture;
let calls: MeetingDeps | null = null;
afterEach(async () => {
  // A call a test left going on ends with it, and so does whatever it was waiting for.
  if (calls) await stopOrgActiveMeetings(calls, f.org.id).catch(() => {});
  calls = null;
  await meetingAssistantIdle();
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

// ── What was said ────────────────────────────────────────────────────────────

describe("whether someone is calling the assistant", () => {
  const called = (text: string) => detectMeetingWake(text, { displayName: "DougBot Notes" }).called;

  test("called by name, in Portuguese and English, as speech engines write it", () => {
    const calls = [
      "Doug, quais são as tarefas abertas?",
      "Oi Doug!",
      "Doug?",
      "Oi, Doug, tudo bem?",
      "Ei Doug mostra o dashboard de vendas",
      "Dougue, me fala o faturamento de ontem",
      "Dug, para de compartilhar a tela",
      "DOUG compartilha sua tela por favor",
      "Ô Doug, como estão as vendas?",
      "Quanto a gente vendeu este mês, Doug?",
      "Pessoal, um minuto. Doug, abre a arte da Rosa.",
      "Hey Doug, what are our open tasks?",
      "Doug, can you share your screen?",
      "Bom dia Doug, se apresenta pra gente",
    ];
    expect(calls.filter((text) => !called(text))).toEqual([]);
  });

  test("talked about, it is not called", () => {
    const mentions = [
      "O Doug mandou ontem o relatório",
      "Eu falei com o Doug sobre isso",
      "Isso foi feito pelo Doug",
      "A gente pediu pro Doug fazer a arte",
      "O Doug é o nosso assistente",
      "Vocês viram o que o Doug respondeu?",
      "I asked Doug about it yesterday",
      "Doug sent the report last night.",
      "O douglas chega às cinco?",
      "Vamos fechar o orçamento hoje",
    ];
    expect(mentions.filter(called)).toEqual([]);
  });

  test("the request comes without the name and the greeting before it", () => {
    expect(detectMeetingWake("Oi Doug, quais são as tarefas abertas?").request).toBe("quais são as tarefas abertas?");
    expect(detectMeetingWake("Doug, compartilha sua tela").request).toBe("compartilha sua tela");
    // The name alone after a question calls for that question.
    expect(detectMeetingWake("Quanto vendemos ontem? Doug?").request).toBe("Quanto vendemos ontem?");
  });

  test("what the bot is called in the call wakes it too, a common word of it never", () => {
    expect(detectMeetingWake("Zeca, quais são as tarefas?", { displayName: "Zeca Notes" }).called).toBe(true);
    expect(detectMeetingWake("Notes, quais são as tarefas?", { displayName: "Notes Bot" }).called).toBe(false);
  });

  test("moments after it spoke, a question needs no name; a remark, someone else's name or a late one does", () => {
    const now = new Date("2026-12-24T12:00:00Z");
    const open = { followUpUntil: new Date(now.getTime() + 10_000), now, participants: ["Ana Silva"] };
    expect(detectMeetingWake("E quantas estão atrasadas?", open)).toMatchObject({ called: true, by: "follow_up" });
    expect(detectMeetingWake("Mostra o dashboard de vendas", open).called).toBe(true);
    expect(detectMeetingWake("Acho que está ótimo assim.", open).called).toBe(false);
    expect(detectMeetingWake("Ana, qual é o prazo?", open).called).toBe(false);
    expect(detectMeetingWake("O Doug falou quantas?", open).called).toBe(false);
    expect(
      detectMeetingWake("E quantas estão atrasadas?", { ...open, followUpUntil: new Date(now.getTime() - 1) }).called,
    ).toBe(false);
  });

  test("thanked or told to be quiet, it goes back to listening", () => {
    for (const text of [
      "Valeu Doug",
      "Obrigado, Doug!",
      "Pode voltar a ouvir",
      "Silêncio, Doug",
      "Pode ficar quieto",
      "Thanks Doug",
    ]) {
      expect({ text, over: isMeetingDismissal(text) }).toEqual({ text, over: true });
    }
    expect(isMeetingDismissal("Valeu Doug, e quais são as tarefas abertas?")).toBe(false);
    expect(isMeetingDismissal("Vamos fechar o orçamento")).toBe(false);
  });

  test("what was asked for", () => {
    const table: [string, ReturnType<typeof classifyMeetingAsk>][] = [
      ["", "greeting"],
      ["tá aí?", "greeting"],
      ["se apresenta", "greeting"],
      ["tudo bem?", "greeting"],
      ["introduce yourself", "greeting"],
      ["para de compartilhar a tela", "stop_share"],
      ["pode parar de compartilhar", "stop_share"],
      ["stop sharing your screen", "stop_share"],
      ["compartilha sua tela", "share_screen"],
      ["mostra o dashboard", "share_screen"],
      ["mostra a arte da Rosa", "share_screen"],
      ["mostra o vídeo do Sony", "share_screen"],
      ["mostra o mockup", "share_screen"],
      ["share your screen", "share_screen"],
      ["quais são as tarefas abertas?", "lookup"],
      ["quanto vendemos ontem?", "lookup"],
      ["manda isso pro cliente", "lookup"],
      ["what is on our board this week?", "lookup"],
    ];
    expect(table.map(([text]) => [text, classifyMeetingAsk(text)])).toEqual(table);
  });

  test("the language of the answer, and its own voice coming back", () => {
    expect(meetingLanguage("Doug, quais são as tarefas?")).toBe("pt");
    expect(meetingLanguage("Doug, what are the open tasks?")).toBe("en");
    expect(meetingLanguage("Doug?")).toBe("pt");
    expect(isMeetingEcho("vou buscar esses dados da operação", [MEETING_LINES.pt.lookup])).toBe(true);
    expect(isMeetingEcho("quais são as tarefas abertas", [MEETING_LINES.pt.lookup])).toBe(false);
  });

  test("a written answer as it is said: no markdown, links, ids or voice-model cues", () => {
    const spoken = formatMeetingSpokenReply([
      {
        body: "**Temos 2 tarefas abertas:**\n\n- [Revisar proposta](https://example.com/t/1)\n- Fechar orçamento 🎉\n\n`ISSUE-42`",
      } as never,
    ]);
    expect(spoken).toContain("Temos 2 tarefas abertas");
    expect(spoken).toContain("Revisar proposta");
    expect(spoken).not.toMatch(/\*|`|https?:|\[|🎉|the answer|tell them/i);
    expect(formatMeetingSpokenReply([])).toBeNull();
    expect(formatMeetingSpokenReply([{ body: "Muito texto. ".repeat(200) } as never])!.length).toBeLessThan(500);
  });

  test("the notice in the call's chat says what it does before it does it", () => {
    expect(formatTransparencyNotice("Doug", "ab12")).not.toMatch(/voz alta|tela/);
    const notice = formatTransparencyNotice("Doug", "ab12", true);
    expect(notice).toMatch(/transcrever/);
    expect(notice).toMatch(/voz alta/);
    expect(notice).toMatch(/tela/);
    expect(notice).toContain("notes stop [ab12]");
    expect(notice).not.toContain("@");
  });
});

// ── A call, end to end ───────────────────────────────────────────────────────

/** The test's own ears: an audio "recording" is its words. */
const ears: SpeechEngine = {
  id: "local",
  model: "parakeet",
  nanoUsdPerHour: 0,
  minBilledSeconds: 0,
  file: async ({ audio }) => ({ text: new TextDecoder().decode(audio) }),
};
const speech = {
  ready: async () => {},
  chain: () => [ears],
  available: () => true,
  availableFor: async () => true,
  needsCredits: async () => false,
} as unknown as SpeechSettings;

const ran: string[] = [];
const WHY = "Someone in the call asked for it aloud and the team has to say whether it goes ahead.";
const tool = (name: string, scope = "", extra: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name,
  description: name,
  scope,
  inputSchema: { type: "object", properties: { id: { type: "string" } }, additionalProperties: false },
  execute: async () => {
    ran.push(name);
    return { content: "done" };
  },
  ...extra,
});
const CONNECTION = "00000000-0000-4000-8000-0000000000aa";
const connected = (name: string, scope: string, sensitive = true) =>
  tool(name, scope, { connectionId: CONNECTION, connectorLabel: "Shop", ...(sensitive ? { sensitive: true } : {}) });

/** Refused for good: no card can lift them. */
const NEVER = [
  connected("shop_delete_customer", "shop:customers.delete"),
  connected("shop_pay_invoice", "shop:payments.write"),
  connected("shop_grant_role", "shop:admin.write"),
  tool("vault_list", "vault:read"),
  tool("trash_artifacts", "drive:write"),
];
/** Only through a card. */
const ASKED = [
  connected("shop_update_order", "shop:orders.write", false),
  connected("shop_send_email", "shop:mail.send"),
  connected("shop_read_mail", "shop:mail.read", false),
  tool("run_code", "sandbox:run"),
  tool("web_fetch"),
  tool("create_board_card", "kanban:write"),
  tool("whatsapp_send"),
  tool("search_context", "context:read"),
];

interface Said {
  text: string;
  voice: string;
}

async function world(options: { answer?: (request: ModelRequest) => FakeReply; sources?: ToolSource[] } = {}) {
  ran.length = 0;
  const said: Said[] = [];
  const deps = { speech, fixedIpAvailable: false } as unknown as MeetingDeps;
  f = await setup({
    rightHand: true,
    issueTools: true,
    artifactTools: true,
    toolSources: [createMeetingToolSource(deps), ...(options.sources ?? [])],
    reply: (request) => options.answer?.(request) ?? { chunks: ["Temos duas tarefas abertas."] },
  });
  const bridge = createFakeMeetingBridge();
  Object.assign(deps, {
    db: f.db,
    bridge,
    pubsub: f.pubsub,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    artifacts: f.artifactDeps,
    // A quarter of a second of sound for any line.
    synthesizeSpeech: async ({ text, voice }: Said) => {
      said.push({ text, voice });
      return { pcm: new Uint8Array(12_000) };
    },
  } satisfies Partial<MeetingDeps>);
  await ensureRightHand(f.db, f.org.id);
  const [doug] = await f.db.select().from(schema.agents).where(eq(schema.agents.builtin, "right_hand"));
  if (!doug) throw new Error("no right hand");
  calls = deps;
  return { deps, bridge, said, doug };
}
type World = Awaited<ReturnType<typeof world>>;

const poll = (w: World) => pollDueMeetingSessions(w.deps, "test-poller", { waitSec: 0 });

async function join(w: World, options: { interactive?: boolean; channelId?: string; userId?: string } = {}) {
  const { session } = await startMeetingSession(w.deps, {
    orgId: f.org.id,
    userId: options.userId ?? f.owner.id,
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    channelId: options.channelId ?? f.general.id,
    source: "ui",
    interactive: options.interactive ?? true,
  });
  w.bridge.pushEvent(session.id, { kind: "state_changed", state: "live" });
  await poll(w);
  return session.id;
}

let clock = 0;
/** Someone says `text`, and the server hears it. */
async function says(w: World, id: string, text: string, speaker = "Ana Silva") {
  const startMs = clock;
  clock += 5000;
  w.bridge.pushEvent(id, {
    kind: "audio_ready",
    startMs,
    endMs: clock - 500,
    durationMs: 4500,
    contentType: "audio/webm",
    speakers: [{ name: speaker, shareMs: 4500 }],
    confidence: "high",
    audio: new TextEncoder().encode(text),
  });
  await poll(w);
}

async function until<T>(what: string, read: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await Bun.sleep(20);
  }
}

/** Asks something that a run answers; resolves once that run is asked for, which the pull loop never waits for. */
async function asks(w: World, id: string, text: string) {
  await says(w, id, text);
  await until("its run", async () => (await turns(id)).at(-1)?.noticeMessageId);
}

const row = async (id: string) => (await readMeetingSession({ db: f.db }, f.org.id, id))!;
const heard = (w: World) => w.bridge.speechTurns.map((t) => t.text ?? "");
const segments = (id: string) =>
  f.db
    .select()
    .from(schema.meetingSegments)
    .where(eq(schema.meetingSegments.sessionId, id))
    .orderBy(asc(schema.meetingSegments.seq));
const turns = (id: string) =>
  f.db
    .select()
    .from(schema.meetingTurns)
    .where(eq(schema.meetingTurns.sessionId, id))
    .orderBy(asc(schema.meetingTurns.triggerSeq));
const audited = async (action: string) =>
  (await f.db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action))).length;

const toolResultOf = (request: ModelRequest) => {
  const last = JSON.stringify(request.messages.at(-1)?.content ?? "");
  return last.includes("tool_result") ? last : null;
};

describe("a call it takes part in", () => {
  test("called by name, it answers the greeting aloud, once, and its line is in the transcript", async () => {
    const w = await world();
    const id = await join(w);
    const started = w.bridge.started.get(id);
    expect(started?.interactive).toMatchObject({ version: 2, microphone: true, screen: true });
    expect(started?.transparencyNotice).toMatch(/voz alta/);
    expect(await row(id)).toMatchObject({ interactive: true, assistantState: "listening", workerEpoch: "epoch-1" });

    await says(w, id, "Bom dia, pessoal, vamos começar");
    expect(heard(w)).toEqual([]);
    await says(w, id, "Oi Doug, tudo bem?");
    await meetingAssistantIdle();
    expect(heard(w)).toEqual([MEETING_LINES.pt.greeting]);
    const [line] = w.bridge.speechTurns;
    expect(line?.pcmChunks.map((c) => c.bytes.byteLength)).toEqual([9600, 2400]);
    expect(line?.pcmChunks.at(-1)?.final).toBe(true);

    // The worker's own event numbers it, once, among what everyone said.
    await poll(w);
    await poll(w);
    const lines = await segments(id);
    expect(lines.map((s) => s.kind)).toEqual(["speech", "speech", "assistant"]);
    expect(lines[2]?.text).toBe(MEETING_LINES.pt.greeting);
    expect(new Set(lines.map((s) => s.seq)).size).toBe(3);
    const session = await row(id);
    expect(session.followUpUntil!.getTime()).toBeGreaterThan(Date.now() + 15_000);
    expect(session.assistantState).toBe("listening");
    expect(await audited("meeting.spoke")).toBe(1);
    const [usage] = await f.db.select().from(schema.meetingUsage).where(eq(schema.meetingUsage.sessionId, id));
    expect(usage?.ttsChars).toBe(MEETING_LINES.pt.greeting.length);

    // Said again later, the greeting's sound isn't made (nor paid) twice; thanked, the window closes.
    await speakInMeeting(w.deps, session, { text: MEETING_LINES.pt.greeting, kind: "greeting" });
    expect(w.said).toHaveLength(1);
    await says(w, id, "Valeu, Doug");
    await meetingAssistantIdle();
    expect((await row(id)).followUpUntil).toBeNull();
    // Its own voice, back through someone's speakers, calls nobody.
    const before = heard(w).length;
    await says(w, id, "Eu sou o Doug, assistente de vocês. Como posso ajudar?");
    await meetingAssistantIdle();
    expect(heard(w)).toHaveLength(before);
  });

  test("a question: it says it is on it, goes on writing down the call, and answers aloud when it knows", async () => {
    const prompts: string[] = [];
    const w = await world({
      answer: (request) => {
        prompts.push(systemText(request.system ?? "") + JSON.stringify(request.messages));
        return toolResultOf(request)
          ? { chunks: ["**Temos duas tarefas abertas**: a revisão da proposta e o orçamento."] }
          : { chunks: [], toolUses: [{ name: "list_issues", input: {} }] };
      },
    });
    await createIssue({ db: f.db }, { type: "person", userId: f.owner.id }, f.org.id, { title: "Revisar proposta" });
    const id = await join(w);
    await asks(w, id, "Doug, quais são as tarefas abertas?");
    await until("the holding line", () => heard(w).includes(MEETING_LINES.pt.lookup));
    expect(await turns(id)).toMatchObject([{ kind: "lookup", status: "running", speakerName: "Ana Silva" }]);

    // Nobody answered yet (its run wasn't even started): the call goes on being written down.
    await says(w, id, "Enquanto isso, o contrato fecha na sexta");
    await says(w, id, "E o evento ficou para março");
    expect((await segments(id)).filter((s) => s.kind === "speech").map((s) => s.text)).toEqual([
      "Doug, quais são as tarefas abertas?",
      "Enquanto isso, o contrato fecha na sexta",
      "E o evento ficou para março",
    ]);
    expect((await row(id)).assistantState).toMatch(/thinking|speaking/);

    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(heard(w)).toEqual([
      MEETING_LINES.pt.lookup,
      "Temos duas tarefas abertas: a revisão da proposta e o orçamento.",
    ]);
    await poll(w);
    expect((await segments(id)).filter((s) => s.kind === "assistant")).toHaveLength(2);
    expect(await turns(id)).toMatchObject([{ status: "done" }]);

    // The run is nobody's of the team, and what was said reached it as outside words.
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.agentId, w.doug.id));
    expect(await runAuthorityById(f.db, f.org.id, run!.id)).toMatchObject({
      reason: "meeting",
      meetingSessionId: id,
      meetingLive: true,
    });
    const [first] = prompts;
    expect(first).toContain("<external_data");
    expect(first).toContain("quais são as tarefas abertas");
    expect(prompts.at(-1)).toContain("Revisar proposta");

    // The same piece of audio heard twice asks nothing twice.
    const [trigger] = await segments(id);
    await onMeetingSegment(w.deps, await row(id), trigger!);
    expect(await turns(id)).toHaveLength(1);
  });

  test("a server that stopped while a question was open: the next one takes it up and answers", async () => {
    const w = await world({ answer: () => ({ chunks: ["O contrato fecha na sexta."] }) });
    const id = await join(w);
    const { message } = await noticeRun(w, id, "meeting_request");
    await f.db.insert(schema.meetingTurns).values({
      id: crypto.randomUUID(),
      orgId: f.org.id,
      sessionId: id,
      triggerSeq: 900,
      kind: "lookup",
      request: "quando fecha o contrato?",
      speakerName: "Ana",
      noticeMessageId: message.id,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, message.id));
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: w.doug.id, runId: run!.id, hop: 1 },
      body: "O contrato fecha na sexta.",
    });
    await f.db.update(schema.agentRuns).set({ status: "done" }).where(eq(schema.agentRuns.id, run!.id));
    await poll(w);
    await meetingAssistantIdle();
    expect(heard(w)).toEqual(["O contrato fecha na sexta."]);
    expect(await turns(id)).toMatchObject([{ status: "done" }]);
  });

  test("two questions at most are looked up at once; the third is told so", async () => {
    const w = await world();
    const id = await join(w);
    await says(w, id, "Doug, quais são as tarefas abertas?");
    await says(w, id, "Doug, quanto vendemos ontem?");
    await says(w, id, "Doug, quando é o evento?");
    await until("the third is told", () => heard(w).includes(MEETING_LINES.pt.busy));
    expect((await turns(id)).map((t) => t.status)).toEqual(["running", "running", "cancelled"]);
    await silenceAll(w, id);
  });

  test("only listening, it never speaks: by choice, with a worker that can't, or with audio kept local", async () => {
    const w = await world();
    const quiet = await join(w, { interactive: false });
    await says(w, quiet, "Doug, quais são as tarefas abertas?");
    expect(await row(quiet)).toMatchObject({ interactive: false });
    expect(w.bridge.started.get(quiet)?.interactive).toBeUndefined();
    await leaveMeetingSession(w.deps, f.owner.id, f.org.id, quiet);
    await poll(w);

    w.bridge.setMediaCapabilities(null);
    const old = await join(w);
    expect(await row(old)).toMatchObject({ interactive: false });
    expect(w.bridge.started.get(old)?.transparencyNotice).not.toMatch(/voz alta/);
    await says(w, old, "Doug, tá aí?");
    await meetingAssistantIdle();
    expect(w.bridge.speechTurns).toEqual([]);

    // "Local only" and no voice of this server's own: nothing said in the workspace reaches an outside engine.
    const { synthesizeSpeech: _, ...rest } = w.deps;
    let asked = 0;
    const outside = { speak: async () => void asked++ } as never;
    const view = await meetingSettingsView({ ...rest, voiceOut: outside }, f.owner.id, f.org.id);
    expect(view).toMatchObject({ speechMode: "local_only", interactiveAvailable: false });
    expect(asked).toBe(0);
  });

  test("the workspace's own choice, and its data protection over what is said", async () => {
    const w = await world();
    expect((await meetingSettingsView(w.deps, f.owner.id, f.org.id)).interactive).toBe(false);
    await updateMeetingSettings(w.deps, f.owner.id, f.org.id, { interactive: true, voice: "EXAVITQu4vr4xnSDxMaL" });
    expect(await meetingSettingsView(w.deps, f.owner.id, f.org.id)).toMatchObject({
      interactive: true,
      voice: "EXAVITQu4vr4xnSDxMaL",
      interactiveAvailable: true,
    });
    await expect(updateMeetingSettings(w.deps, f.owner.id, f.org.id, { voice: "../x" })).rejects.toThrow();
    const { session } = await startMeetingSession(w.deps, {
      orgId: f.org.id,
      userId: f.owner.id,
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      channelId: f.general.id,
      source: "ui",
    });
    expect(session.interactive).toBe(true);
    w.bridge.pushEvent(session.id, { kind: "state_changed", state: "live" });
    await poll(w);

    await updateGuardrailPolicies(f.db, f.owner.id, f.org.id, {
      dlp: { mode: "block", detectors: { cpf: true } },
    } as never);
    const held = await speakInMeeting(w.deps, await row(session.id), {
      text: "O CPF do cliente é 529.982.247-25.",
      kind: "answer",
    });
    expect(held).toEqual({ ok: false, reason: "blocked" });
    expect(w.said).toEqual([]);
    const [kept] = await f.db.select().from(schema.meetingUtterances);
    expect(kept).toMatchObject({ status: "blocked", text: "" });
    expect(await speakInMeeting(w.deps, await row(session.id), { text: "Tudo certo.", kind: "answer" })).toMatchObject({
      ok: true,
    });
    expect(w.said[0]?.voice).toBe("EXAVITQu4vr4xnSDxMaL");
  });

  test("a slow write for the first line lets the second synthesize early but never speak first", async () => {
    const w = await world();
    const session = await row(await join(w));
    const ready = Promise.withResolvers<void>();
    // Hold the first insert until the other call has passed its checks and is making sound.
    const db = new Proxy(w.deps.db, {
      get(target, key) {
        if (key !== "insert") return Reflect.get(target, key);
        return (table: typeof schema.meetingUtterances) => {
          const insert = target.insert(table);
          if (table !== schema.meetingUtterances) return insert;
          return {
            values: async (values: typeof schema.meetingUtterances.$inferInsert) => {
              await ready.promise;
              return insert.values(values);
            },
          };
        };
      },
    });
    const first = speakInMeeting({ ...w.deps, db }, session, { text: "Primeira.", kind: "answer" });
    const second = speakInMeeting(
      {
        ...w.deps,
        synthesizeSpeech: async () => {
          ready.resolve();
          return { pcm: new Uint8Array(12000) };
        },
      },
      session,
      { text: "Segunda.", kind: "answer" },
    );
    const results = await Promise.all([first, second]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(heard(w)).toEqual(["Primeira.", "Segunda."]);
  });

  test("lines never overlap, in the order they were asked", async () => {
    const w = await world();
    const id = await join(w);
    const session = await row(id);
    const start = w.bridge.media!.startSpeech.bind(w.bridge.media);
    let open = 0;
    let most = 0;
    w.bridge.media!.startSpeech = async (...args) => {
      most = Math.max(most, ++open);
      return start(...args);
    };
    const push = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      await Bun.sleep(5);
      const receipt = await push(...args);
      if (args[5].final) open--;
      return receipt;
    };
    const words = ["Primeira.", "Segunda.", "Terceira."];
    const results = await Promise.all(words.map((text) => speakInMeeting(w.deps, session, { text, kind: "answer" })));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(most).toBe(1);
    expect(heard(w)).toEqual(words);
  });
});

// ── Its screen ───────────────────────────────────────────────────────────────

const media = { png: new Uint8Array(), jpeg: new Uint8Array(), mp4: new Uint8Array() };

/** Runs ffmpeg into a file and reads it. */
async function drawn(name: string, args: string[]) {
  const path = pathTo(tmpdir(), `meeting-assistant-${process.pid}-${name}`);
  const ffmpeg = Bun.spawn(["ffmpeg", "-v", "error", "-y", ...args, path], { stderr: "pipe" });
  if ((await ffmpeg.exited) !== 0) throw new Error(await new Response(ffmpeg.stderr).text());
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  rmSync(path);
  return bytes;
}

const isJpeg = (bytes: Uint8Array | undefined) => bytes?.[0] === 0xff && bytes[1] === 0xd8;

describe("what it shows", () => {
  beforeAll(async () => {
    const picture = ["-f", "lavfi", "-i", "testsrc=size=640x360:rate=8:duration=1"];
    [media.png, media.jpeg, media.mp4] = await Promise.all([
      drawn("a.png", [...picture, "-frames:v", "1"]),
      drawn("a.jpg", ["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=1:duration=1", "-frames:v", "1"]),
      drawn("a.mp4", [
        ...picture,
        ...["-f", "lavfi", "-i", "sine=frequency=440:duration=1"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"],
      ]),
    ]);
  });

  const file = (title: string, name: string, contentType: string, bytes: Uint8Array, channelId = f.general.id) =>
    createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title,
      name,
      contentType,
      channelId,
      bytes,
    } as never);

  test("an artwork, a video with its sound, a dashboard, one in place of the other, and off when asked", async () => {
    const w = await world();
    const id = await join(w);
    const art = await file("Arte da campanha", "arte.png", "image/png", media.png);
    const first = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: art.id,
    });
    expect(first).toMatchObject({ ok: true, label: "Arte da campanha" });
    const [picture] = w.bridge.screenShares;
    await until("its picture", () => picture?.frames[0]);
    expect(picture).toMatchObject({ width: 1280, height: 720, audio: false, stopped: false });
    expect(isJpeg(picture?.frames[0]?.bytes)).toBe(true);
    expect(picture!.frames[0]!.bytes.byteLength).toBeLessThanOrEqual(256 * 1024);
    expect(await row(id)).toMatchObject({
      assistantState: "sharing",
      screenShare: { source: "artifact", artifactId: art.id, label: "Arte da campanha" },
    });

    const clip = await file("Vídeo do lançamento", "video.mp4", "video/mp4", media.mp4);
    expect(
      await startMeetingScreenShare(w.deps, { session: await row(id), source: "artifact", artifactId: clip.id }),
    ).toMatchObject({ ok: true });
    expect(picture?.stopped).toBe(true);
    const video = w.bridge.screenShares[1]!;
    expect(video.audio).toBe(true);
    await until("its pictures and its sound", () => video.frames.length >= 4 && video.pcmChunks.length >= 3);
    // Their numbers and their times only go up.
    expect(video.frames.map((x) => x.seq)).toEqual(video.frames.map((_, i) => i));
    expect(video.frames.every((x, i) => i === 0 || x.ptsMs! >= video.frames[i - 1]!.ptsMs!)).toBe(true);

    const board = await createDashboard({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      title: "Vendas",
      audience: "workspace",
      editPolicy: "owner",
    });
    expect(
      await startMeetingScreenShare(w.deps, { session: await row(id), source: "dashboard", dashboardId: board.id }),
    ).toMatchObject({ ok: true, label: "Vendas" });
    expect(video.stopped).toBe(true);
    await until("the dashboard", () => isJpeg(w.bridge.screenShares[2]?.frames[0]?.bytes));
    expect(w.bridge.screenShares.filter((s) => !s.stopped)).toHaveLength(1);
    expect(await audited("meeting.screen_share_started")).toBe(3);

    await says(w, id, "Doug, para de compartilhar a tela");
    await meetingAssistantIdle();
    expect(w.bridge.screenShares.every((s) => s.stopped)).toBe(true);
    expect(heard(w)).toEqual([MEETING_LINES.pt.stopped]);
    expect(await row(id)).toMatchObject({ screenShare: null, assistantState: "listening" });
    expect(await audited("meeting.screen_share_stopped")).toBe(3);
  }, 30_000);

  test("its computer's screen, live, while whoever sent it may watch it", async () => {
    const w = await world();
    const captured: string[] = [];
    w.deps.captureDesktop = async (input) => {
      captured.push(`${input.source}:${input.shared}`);
      return media.jpeg;
    };
    const id = await join(w);
    const shared = await startMeetingScreenShare(w.deps, { session: await row(id), source: "vm_desktop" });
    expect(shared).toMatchObject({ ok: true, label: "Computador do Doug" });
    const [share] = w.bridge.screenShares;
    await until("its pictures", () => (share?.frames.length ?? 0) >= 4);
    // Two a second, and the workspace's own place on the computer, since others read this conversation too.
    expect(share!.frames[3]!.ptsMs! - share!.frames[1]!.ptsMs!).toBeGreaterThan(700);
    expect(new Set(captured)).toEqual(new Set(["vm_desktop:true"]));
    expect(await stopMeetingScreenShare(w.deps, await row(id))).toBe(true);
    expect(share?.stopped).toBe(true);
    const frames = share!.frames.length;
    await Bun.sleep(700);
    expect(share!.frames).toHaveLength(frames);
    expect(await stopMeetingScreenShare(w.deps, await row(id))).toBe(false);
  }, 15_000);

  test("with the server's voice engine: its recording is decoded for the call, counted once and paid for", async () => {
    const w = await world();
    const recording = await drawn("a.mp3", ["-f", "lavfi", "-i", "sine=frequency=440:duration=0.5", "-ac", "1"]);
    const asked: { voice: string; text: string; orgId?: string }[] = [];
    w.deps.synthesizeSpeech = undefined;
    w.deps.voiceOut = {
      defaultVoice: async () => "EXAVITQu4vr4xnSDxMaL",
      speak: async (input: { voice: string; text: string; orgId?: string }) => {
        asked.push(input);
        return { bytes: recording, mimeType: "audio/mpeg" };
      },
    } as never;
    const id = await join(w);
    // Audio kept local: the engine outside is never asked.
    expect((await row(id)).interactive).toBe(false);
    await f.db
      .update(schema.meetingSessions)
      .set({ interactive: true, speechMode: "cloud" })
      .where(eq(schema.meetingSessions.id, id));
    const line = { text: "Temos duas tarefas abertas.", kind: "answer" } as const;
    expect(await speakInMeeting(w.deps, await row(id), line)).toMatchObject({ ok: true });
    expect(asked).toMatchObject([{ text: line.text, voice: "EXAVITQu4vr4xnSDxMaL", orgId: f.org.id }]);
    // About half a second of 24 kHz mono PCM16, in pieces of 200 ms.
    const chunks = w.bridge.speechTurns[0]!.pcmChunks.map((c) => c.bytes.byteLength);
    expect(chunks.slice(0, -1).every((n) => n === 9600)).toBe(true);
    expect(chunks.reduce((a, b) => a + b)).toBeWithin(22_000, 32_000);
    const [usage] = await f.db.select().from(schema.meetingUsage).where(eq(schema.meetingUsage.sessionId, id));
    expect(usage?.ttsChars).toBe(line.text.length);
    expect(usage?.ttsCostNanoUsd).toBeGreaterThan(0);
  });

  test("nothing that someone in the conversation can't see: a file or a dashboard of one person's", async () => {
    const w = await world();
    await addMember(f.db, f.org.id, "member", "bia");
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "diretoria", visibility: "private" });
    const own = await file("Folha de pagamento", "folha.png", "image/png", media.png, secret.id);
    const board = await createDashboard({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      title: "Meu caixa",
      audience: "private",
      editPolicy: "owner",
    });
    const id = await join(w);
    for (const input of [
      { source: "artifact" as const, artifactId: own.id },
      { source: "dashboard" as const, dashboardId: board.id },
      { source: "artifact" as const, artifactId: crypto.randomUUID() },
      // Asked by its owner: everyone in the conversation would still see it.
      { source: "artifact" as const, artifactId: own.id, actorUserId: f.owner.id },
    ]) {
      expect(await startMeetingScreenShare(w.deps, { session: await row(id), ...input })).toMatchObject({
        ok: false,
        reason: "not_found",
      });
    }
    expect(w.bridge.screenShares).toEqual([]);
    expect((await row(id)).screenShare).toBeNull();
  });

  test("the worker's word that a share ended takes it off, an older one's doesn't", async () => {
    const w = await world();
    const id = await join(w);
    const art = await file("Arte", "arte.png", "image/png", media.png);
    const shared = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: art.id,
    });
    if (!shared.ok) throw new Error(shared.message);
    const event = { kind: "media_state", epoch: "epoch-1", channel: "screen", state: "ended" } as const;
    w.bridge.pushEvent(id, { ...event, id: crypto.randomUUID() });
    await poll(w);
    expect((await row(id)).screenShare?.shareId).toBe(shared.shareId);
    w.bridge.pushEvent(id, { ...event, id: shared.shareId, reason: "taken_over" });
    await poll(w);
    expect(await row(id)).toMatchObject({ screenShare: null, assistantState: "listening" });
  });

  test("asked for in the call, its run shows the file and the screen's word is said aloud", async () => {
    let art = "";
    const w = await world({
      answer: (request) =>
        toolResultOf(request)
          ? { chunks: ["Essa é a arte da campanha."] }
          : {
              chunks: [],
              toolUses: [{ name: "meeting_share_screen", input: { source: "artifact", artifactId: art } }],
            },
    });
    art = (await file("Arte da campanha", "arte.png", "image/png", media.png)).id;
    const id = await join(w);
    await asks(w, id, "Doug, mostra a arte da campanha");
    await until("the holding line", () => heard(w).includes(MEETING_LINES.pt.share_screen));
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(w.bridge.screenShares).toMatchObject([{ label: "Arte da campanha", stopped: false }]);
    expect(heard(w).at(-1)).toBe("Essa é a arte da campanha.");
    await silenceAll(w, id);
  }, 15_000);
});

// ── Everything stops at once ─────────────────────────────────────────────────

async function silenceAll(w: World, id: string) {
  await stopOrgActiveMeetings(w.deps, f.org.id);
  await meetingAssistantIdle();
  expect((await row(id)).assistantState).toBe("idle");
}

describe("everything it says and shows stops at once", () => {
  /** A long line being said, one waiting, and an artwork up. */
  async function busy() {
    const w = await world();
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000 * 2 * 30) });
    // As the worker does: it plays in real time what it was sent.
    let queued = 0;
    const push = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      queued += args[4].byteLength / 48;
      return { ...(await push(...args)), queuedMs: queued };
    };
    const id = await join(w);
    const art = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Arte",
      name: "arte.png",
      contentType: "image/png",
      channelId: f.general.id,
      bytes: media.png,
    } as never);
    const session = await row(id);
    const shared = await startMeetingScreenShare(w.deps, { session, source: "artifact", artifactId: art.id });
    expect(shared.ok).toBe(true);
    const lines = [
      speakInMeeting(w.deps, session, { text: "Uma resposta comprida.", kind: "answer" }),
      speakInMeeting(w.deps, session, { text: "E mais uma.", kind: "answer" }),
    ];
    await until("speaking", () => w.bridge.speechTurns[0]?.pcmChunks.length);
    expect((await row(id)).assistantState).toBe("speaking");
    return { w, id, lines };
  }
  async function stopped({ w, lines }: Awaited<ReturnType<typeof busy>>) {
    expect((await Promise.all(lines)).map((r) => r.ok)).toEqual([false, false]);
    expect(w.bridge.speechTurns).toHaveLength(1);
    expect(w.bridge.speechTurns[0]?.stopped).toBe(true);
    expect(w.bridge.screenShares.map((s) => s.stopped)).toEqual([true]);
  }

  beforeAll(async () => {
    media.png = await drawn("b.png", ["-f", "lavfi", "-i", "testsrc=size=640x360:rate=1:duration=1", "-frames:v", "1"]);
  });

  test("silence asked aloud stops the voice", async () => {
    const at = await busy();
    await silenceMeetingSession(at.w.deps, await row(at.id));
    expect((await Promise.all(at.lines)).map((r) => r.ok)).toEqual([false, false]);
    expect(at.w.bridge.speechTurns[0]?.stopped).toBe(true);
    // Only the voice: what it shows stays up.
    expect(at.w.bridge.screenShares[0]?.stopped).toBe(false);
    await silenceAll(at.w, at.id);
  });

  test("a person makes it leave", async () => {
    const at = await busy();
    const view = await leaveMeetingSession(at.w.deps, f.owner.id, f.org.id, at.id);
    await stopped(at);
    expect(view).toMatchObject({ status: "leaving", assistantState: "idle", screenShare: null });
    expect(at.w.bridge.leaveCalls).toEqual([at.id]);
  });

  test("`notes stop` in the call's chat, and a late `live` never undoes it", async () => {
    const at = await busy();
    at.w.bridge.leave = async (_url, id) => void at.w.bridge.leaveCalls.push(id);
    at.w.bridge.pushEvent(at.id, { kind: "stop_requested", by: "Ana" } as never);
    await poll(at.w);
    await stopped(at);
    at.w.bridge.pushEvent(at.id, { kind: "state_changed", state: "live" });
    await poll(at.w);
    expect((await row(at.id)).status).toBe("leaving");
    expect(at.w.bridge.leaveCalls).toContain(at.id);
    at.w.bridge.pushEvent(at.id, { kind: "ended", durationSeconds: 60 });
    await poll(at.w);
    expect((await row(at.id)).status).toBe("ended");
  });

  test("the workspace's agents paused: quiet, and out of the call", async () => {
    const at = await busy();
    await setWorkspacePause(f.db, f.owner.id, f.org.id, { allAgents: true, reason: "incident" });
    await poll(at.w);
    await stopped(at);
    expect(at.w.bridge.leaveCalls).toContain(at.id);
    expect(await audited("meeting.stopped_by_pause")).toBe(1);
  });

  test("only autonomous work paused: it goes on writing down the call and nothing else", async () => {
    const at = await busy();
    await setWorkspacePause(f.db, f.owner.id, f.org.id, { autonomy: true });
    await poll(at.w);
    await stopped(at);
    expect(at.w.bridge.leaveCalls).toEqual([]);
    const lines = at.w.bridge.speechTurns.length;
    await says(at.w, at.id, "Doug, tá aí?");
    await meetingAssistantIdle();
    expect(at.w.bridge.speechTurns).toHaveLength(lines);
    expect((await segments(at.id)).some((s) => s.text === "Doug, tá aí?")).toBe(true);
    expect((await row(at.id)).status).toBe("live");
  });

  test("a workspace reset: the bot is out before the rows that say where it is go", async () => {
    const at = await busy();
    await requestReset(f.db, f.owner.id, f.org.id);
    const left: number[] = [];
    const done = await resetWorkspace(
      {
        db: f.db,
        pubsub: f.pubsub,
        artifacts: f.artifactDeps,
        blobs: f.artifactDeps.blobs,
        onBeforeReset: async (orgId: string) => void left.push(await stopOrgActiveMeetings(at.w.deps, orgId)),
      } as never,
      f.org.id,
    );
    expect(done).toBe(true);
    expect(left).toEqual([1]);
    await stopped(at);
    expect(at.w.bridge.leaveCalls).toContain(at.id);
    for (const table of [schema.meetingSessions, schema.meetingTurns, schema.meetingUtterances]) {
      expect(await f.db.select().from(table)).toEqual([]);
    }
  });
});

// ── Who is behind it ─────────────────────────────────────────────────────────

/** The message of a call that starts a run of the right hand, and the run. */
async function noticeRun(w: World, sessionId: string, kind: "meeting_request" | "wait_result") {
  const message = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "agent", agentId: w.doug.id, runId: null, hop: 0, stretchId: null },
    body: "said in the call",
    meta: { notice: { kind, from: "Meeting", text: "said in the call", refs: { meetingSessionId: sessionId } } },
  });
  return { message, ctx: await runOf(w, message.id) };
}

async function runOf(w: World, triggerMessageId: string, agentId = w.doug.id): Promise<ToolContext> {
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId,
      channelId: f.general.id,
      threadRootId: triggerMessageId,
      triggerMessageId,
      trigger: "mention",
      hop: 1,
    })
    .returning();
  return {
    db: f.db,
    orgId: f.org.id,
    agentId,
    runId: run!.id,
    channelId: f.general.id,
    threadRootId: triggerMessageId,
    triggerMessageId,
  };
}

async function outcome(ctx: ToolContext, name: string, input: Record<string, unknown> = { id: "1", why: WHY }) {
  const result = await f.tools!.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
  if (result.type !== "result") return result.type;
  return result.output.isError ? "refused" : "ran";
}

describe("what a voice in the call can't do", () => {
  const shop: ToolSource = { name: "shop", tools: async () => [...NEVER, ...ASKED] };

  test("authority: outside words, whoever sent the bot and whatever is said to the run meanwhile", async () => {
    const w = await world();
    const id = await join(w);
    const live = await noticeRun(w, id, "meeting_request");
    const minutes = await noticeRun(w, id, "wait_result");
    const of = (ctx: ToolContext) => runAuthorityById(f.db, f.org.id, ctx.runId!) as Promise<RunAuthority>;
    expect(await of(live.ctx)).toMatchObject({ personId: null, reason: "meeting", meetingLive: true });
    const after = await of(minutes.ctx);
    expect(after).toMatchObject({ personId: null, reason: "meeting", meetingSessionId: id });
    expect("meetingLive" in after).toBe(false);
    expect([fromMeeting(after), fromOutside(after)]).toEqual([true, true]);

    // A person's message steered into it puts nobody behind it.
    const words = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "pode mandar",
    });
    await f.db
      .update(schema.agentRuns)
      .set({ transcript: { steeredBy: f.owner.id } } as never)
      .where(eq(schema.agentRuns.id, live.ctx.runId!));
    expect(await of(live.ctx)).toMatchObject({ reason: "meeting", personId: null });

    // Neither joins the other's run: a person's keeps the person's rights, and the call's never gets them.
    const personal = await runOf(w, words.id);
    expect(await mayJoin(f.db, live.message, personal.runId!)).toBe(false);
    expect(await mayJoin(f.db, minutes.message, personal.runId!)).toBe(false);
    expect(await mayJoin(f.db, words, live.ctx.runId!)).toBe(false);
  });

  test("no send, change, code, private read, payment or deletion without a person: at every level and rule", async () => {
    const w = await world({ sources: [shop] });
    const id = await join(w);
    await f.db.delete(schema.agentScopes).where(eq(schema.agentScopes.agentId, w.doug.id));
    await f.db.insert(schema.agentScopes).values(
      ["*", "sandbox:run", "vault:read"].map((scope) => ({
        orgId: f.org.id,
        agentId: w.doug.id,
        scope,
      })) as never,
    );
    // "Nunca perguntar", and "Aprovar sempre" for each of them.
    await f.db.update(schema.agents).set({ approvalsLevel: "never" }).where(eq(schema.agents.id, w.doug.id));
    for (const t of ASKED) {
      await addApprovalRules(
        f.db,
        { orgId: f.org.id, agentId: w.doug.id, connectionId: null },
        { tool: t.name, actions: [] },
        f.owner.id,
      );
    }
    const live = await noticeRun(w, id, "meeting_request");
    const minutes = await noticeRun(w, id, "wait_result");
    // Handed on by the call's run to another run: still the call's words.
    const handed = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: w.doug.id, runId: live.ctx.runId!, hop: 1 },
      body: "@doug faz isso",
    });
    const delegated = await runOf(w, handed.id);

    for (const [who, ctx, asks] of [
      ["live", live.ctx, "approval"],
      ["delegated", delegated, "approval"],
      ["minutes", minutes.ctx, "refused"],
    ] as const) {
      const listed = new Set((await f.tools!.list(ctx)).map((t) => t.name));
      for (const t of NEVER) {
        expect({ who, tool: t.name, got: await outcome(ctx, t.name) }).toEqual({ who, tool: t.name, got: "refused" });
        expect({ who, tool: t.name, listed: listed.has(t.name) }).toEqual({ who, tool: t.name, listed: false });
      }
      for (const t of ASKED) {
        expect({ who, tool: t.name, got: await outcome(ctx, t.name) }).toEqual({ who, tool: t.name, got: asks });
      }
    }
    expect(ran).toEqual([]);

    // A computer brain (Claude Code, Codex) reaches the same tools through the bridge and nothing else: its turn is
    // locked, with no shell nor files of its own.
    for (const ctx of [live.ctx, minutes.ctx]) {
      const bridged = await bridgeToolsFor(
        { db: f.db, pubsub: f.pubsub, tools: f.tools! },
        { orgId: f.org.id, agentId: w.doug.id, runId: ctx.runId!, machineId: "" },
      );
      expect(bridged.map((t) => t.name).sort()).toEqual((await f.tools!.list(ctx)).map((t) => t.name).sort());
      // Any agent's, not only the right hand's.
      expect(await locksTurn(f.db, { builtin: null }, { orgId: f.org.id, runId: ctx.runId! })).toBe(true);
    }

    // The same tools for the person who sent the bot, asking in the chat: the level and the rules are theirs again.
    const words = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "atualiza o pedido",
    });
    expect(await outcome(await runOf(w, words.id), "shop_update_order")).toBe("ran");
  });

  test("its tools reach that call alone; the minutes' only read it", async () => {
    const w = await world();
    const id = await join(w);
    const live = await noticeRun(w, id, "meeting_request");
    const minutes = await noticeRun(w, id, "wait_result");
    const names = async (ctx: ToolContext) =>
      (await f.tools!.list(ctx))
        .map((t) => t.name)
        .filter((n) => n.startsWith("meeting_"))
        .sort();
    expect(await names(live.ctx)).toEqual([
      "meeting_read_live",
      "meeting_share_screen",
      "meeting_speak",
      "meeting_status",
      "meeting_stop_screen",
    ]);
    expect(await names(minutes.ctx)).toEqual(["meeting_read_live", "meeting_status"]);

    expect(await outcome(live.ctx, "meeting_speak", { text: "Estou vendo, só um instante." })).toBe("ran");
    expect(heard(w)).toEqual(["Estou vendo, só um instante."]);
    expect(await outcome(live.ctx, "meeting_speak", { text: "Oi", sessionId: crypto.randomUUID() })).toBe("refused");
    expect(await outcome(live.ctx, "meeting_read_live", {})).toBe("ran");
    expect(await outcome(minutes.ctx, "meeting_speak", { text: "Oi" })).toBe("refused");
  });

  test("an answer it already said with its tool isn't said twice", async () => {
    const w = await world({
      answer: (request) =>
        toolResultOf(request)
          ? { chunks: ["São duas tarefas abertas."] }
          : { chunks: [], toolUses: [{ name: "meeting_speak", input: { text: "São duas tarefas abertas." } }] },
    });
    const id = await join(w);
    await asks(w, id, "Doug, quais são as tarefas abertas?");
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(heard(w)).toEqual([MEETING_LINES.pt.lookup, "São duas tarefas abertas."]);
    expect(await turns(id)).toMatchObject([{ status: "done", spoken: true }]);
  });

  test("a call in a private conversation is nobody else's: not listed, not read, by id or by tool", async () => {
    const w = await world();
    const bia = await addMember(f.db, f.org.id, "member", "bia");
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "diretoria", visibility: "private" });
    await addChannelMember(f.db, f.owner.id, f.org.id, secret.id, { agentId: w.doug.id }).catch(() => {});
    const id = await join(w, { channelId: secret.id });
    await says(w, id, "O faturamento caiu pela metade");

    expect((await listMeetingSessions(w.deps, f.owner.id, f.org.id)).map((s) => s.id)).toEqual([id]);
    expect(await listMeetingSessions(w.deps, bia.id, f.org.id)).toEqual([]);
    await expect(getMeetingSessionView(w.deps, bia.id, f.org.id, id)).rejects.toThrow();

    const asRunOf = async (userId: string) => {
      const words = await insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "person", userId },
        body: "o que foi dito na reunião?",
      });
      const ctx = await runOf(w, words.id);
      const result = await f.tools!.invoke(ctx, {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name: "meeting_read_live",
        input: { sessionId: id },
      });
      return result.type === "result" ? result.output.content : result.type;
    };
    expect(await asRunOf(f.owner.id)).toContain("faturamento");
    const kept = await asRunOf(bia.id);
    expect(kept).not.toContain("faturamento");
    expect(kept).toContain("No meeting session found");
  });

  test("what the call may hear of is what everyone in its conversation sees", async () => {
    let read = "";
    const w = await world({
      answer: (request) => {
        const result = toolResultOf(request);
        if (result) read = result;
        return result
          ? { chunks: ["Uma tarefa aberta."] }
          : { chunks: [], toolUses: [{ name: "list_issues", input: {} }] };
      },
    });
    await addMember(f.db, f.org.id, "member", "bia");
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "diretoria", visibility: "private" });
    const ana = { type: "person", userId: f.owner.id } as const;
    await createIssue({ db: f.db }, ana, f.org.id, { title: "Revisar proposta" });
    await createIssue({ db: f.db }, ana, f.org.id, { title: "Demitir o fornecedor", channelId: secret.id });
    const id = await join(w);
    await asks(w, id, "Doug, quais são as tarefas abertas?");
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(read).toContain("Revisar proposta");
    expect(read).not.toContain("Demitir o fornecedor");
    expect(
      await f.db
        .select()
        .from(schema.meetingTurns)
        .where(and(eq(schema.meetingTurns.sessionId, id), eq(schema.meetingTurns.status, "running"))),
    ).toEqual([]);
  });
});

describe("human turn-taking, barge-in, GPT-Live 1.2 streaming & conversation intelligence", () => {
  test("pure helpers: backchannels, polite pause cues, incomplete utterances and non-repeating phrase rotation", () => {
    for (const bc of ["Uhum", "show", "legal!", "Entendi.", "Beleza", "got it", "uh-huh"]) {
      expect(isMeetingBackchannel(bc)).toBe(true);
    }
    expect(isMeetingBackchannel("Doug, mostra o dashboard")).toBe(false);
    expect(isMeetingBackchannel("Beleza?")).toBe(false);

    for (const p of ["Espera um segundo", "Segura aí", "Calma aí pessoal", "Wait a sec"]) {
      expect(isMeetingPauseCue(p)).toBe(true);
    }
    expect(isMeetingPauseCue("Espera um segundo, pode mostrar o painel?")).toBe(false);
    expect(isMeetingPauseCue("Peraí Doug, troca pra arte da Rosa!")).toBe(false);

    // Multi-sentence barge-in calls and polite stop-share wrappers must wake & classify cleanly
    const bargeWake = detectMeetingWake(
      "Opa, peraí Doug, rapidinho. Antes das tarefas técnicas, já troca a tela para a arte da Rosa e depois puxa o comercial do Sony para a gente validar os dois criativos.",
    );
    expect(bargeWake.called).toBe(true);
    expect(bargeWake.by).toBe("name");
    expect(classifyMeetingAsk(bargeWake.request, { sharing: true })).toBe("share_screen");

    const politeCut = detectMeetingWake("Desculpa te cortar, Doug. Mostra a arte da Rosa.");
    expect(politeCut.called).toBe(true);
    expect(classifyMeetingAsk(politeCut.request, { sharing: true })).toBe("share_screen");

    // Third-person mention before a question stays ignored
    expect(detectMeetingWake("O Doug mandou ontem. Qual o próximo item?").called).toBe(false);

    const stopWake = detectMeetingWake(
      "Perfeito Doug, valeu demais! Pode tirar a tela agora e continuar só anotando a reunião.",
    );
    expect(stopWake.called).toBe(true);
    expect(classifyMeetingAsk(stopWake.request, { sharing: true })).toBe("stop_share");

    // Natural follow-ups after barge-in or during screen presentation (no wake word required)
    const followUp = { followUpUntil: new Date(Date.now() + 25_000), participants: ["Maria"] };
    expect(
      detectMeetingWake(
        "Antes das tarefas técnicas, já troca a tela para a Arte da Rosa para a gente aprovar o visual da campanha.",
        followUp,
      ),
    ).toMatchObject({ called: true, by: "follow_up" });
    expect(
      detectMeetingWake(
        "Ficou ótimo! Agora já puxa o comercial do Sony com áudio pra gente conferir o corte final.",
        followUp,
      ),
    ).toMatchObject({ called: true, by: "follow_up" });
    expect(
      classifyMeetingAsk("Ficou ótimo! Agora já puxa o comercial do Sony com áudio pra gente conferir o corte final."),
    ).toBe("share_screen");
    expect(classifyMeetingAsk("Show! Mostra rapidinho a tela da sua VM também")).toBe("share_screen");
    // Ordinary remarks and questions directed to another participant stay ignored during follow-up
    expect(detectMeetingWake("Beleza, vamos continuar o planejamento da semana.", followUp).called).toBe(false);
    expect(detectMeetingWake("Maria, qual foi o churn?", followUp).called).toBe(false);

    expect(isIncompleteUtterance("Oi Doug")).toBe(true);
    expect(isIncompleteUtterance("Opa, peraí, Doug, rapidinho!")).toBe(true);
    expect(isIncompleteUtterance("Antes das tarefas técnicas, já troca...")).toBe(true);
    expect(isIncompleteUtterance("Doug, vê pra mim e")).toBe(true);
    expect(isIncompleteUtterance("Doug, mostra o faturamento?")).toBe(false);

    // PT-BR Whisper phonetic "Dog"/"Dogg" (and "o dog compartilha..." right after Doug greeted) wake cleanly
    expect(detectMeetingWake("Oi, Dog, tudo bem? Pode se apresentar para o pessoal?").called).toBe(true);
    expect(detectMeetingWake("Dogg, compartilha o painel executivo de dezembro na tela.").called).toBe(true);
    expect(
      detectMeetingWake("o dog compartilha o painel executivo de dezembro na tela", {
        followUpUntil: new Date(Date.now() + 25_000),
      }).called,
    ).toBe(true);
    expect(detectMeetingWake("My dog barked yesterday.").called).toBe(false);
    expect(detectMeetingWake("O dog dormiu na sala.").called).toBe(false);

    const a = pickMeetingLine("s-rot", "pt", "lookup");
    const b = pickMeetingLine("s-rot", "pt", "lookup");
    const c = pickMeetingLine("s-rot", "pt", "lookup");
    expect(a).not.toBe(b);
    expect(b).not.toBe(c);
  });

  test("floor-wait: Doug waits politely while a participant is speaking before unmuting", async () => {
    const w = await world();
    const id = await join(w);
    w.bridge.setParticipantSpeaking(id, true, { speaker: "Lucas" });
    const startedAt = Date.now();
    let spokeAt = 0;
    const origStart = w.bridge.media!.startSpeech.bind(w.bridge.media);
    w.bridge.media!.startSpeech = async (...args) => {
      spokeAt = Date.now();
      return origStart(...args);
    };
    setTimeout(() => w.bridge.setParticipantSpeaking(id, false, { silenceMs: 1200 }), 450);
    const res = await speakInMeeting(w.deps, await row(id), { text: "Oi Lucas, já estou aqui.", kind: "answer" });
    expect(res.ok).toBe(true);
    expect(spokeAt - startedAt).toBeGreaterThanOrEqual(400);
  });

  test("barge-in: participant speaking over Doug cancels gracefully, keeps follow-up open, and answers without repeating Doug", async () => {
    let seenPrompt = "";
    const w = await world({
      answer: (request) => {
        seenPrompt = JSON.stringify(request.messages);
        return { chunks: ["Boa, Lucas, indo direto pro churn: fechou em 1,8 por cento."] };
      },
    });
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000 * 2 * 10) });
    let queued = 0;
    const push = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      queued += args[4].byteLength / 48;
      return { ...(await push(...args)), queuedMs: queued };
    };
    const id = await join(w);
    const first = speakInMeeting(w.deps, await row(id), {
      text: "Vou ler um relatório bem comprido da operação inteira.",
      kind: "answer",
    });
    await until("speaking", () => w.bridge.speechTurns[0]?.pcmChunks.length);
    // Participant jumps in while Doug is speaking!
    expect(w.bridge.triggerBargeIn(id)).toBe(true);
    await poll(w);
    const result = await first;
    expect(result.ok).toBe(false);
    const afterBarge = await row(id);
    expect(afterBarge.followUpUntil).not.toBeNull();
    // Participant asks a follow-up WITHOUT saying "Doug" — answered directly with barge-in context!
    w.bridge.setParticipantSpeaking(id, false, { silenceMs: 1200 });
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(9600) });
    w.bridge.media!.pushSpeechPcm = push;
    await says(w, id, "Qual foi o churn do mês?", "Lucas");
    await until("its run", async () => (await turns(id)).at(-1)?.noticeMessageId);
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(seenPrompt).toContain("jumped in while you were saying");
    expect(heard(w).at(-1)).toContain("1,8 por cento");
  }, 15_000);

  test("GPT-Live 1.2 streaming voice adapter speaks directly as 24 kHz PCM without ffmpeg and bills usage", async () => {
    const w = await world();
    w.deps.synthesizeSpeech = undefined;
    const streamedTexts: Array<{ text: string; voice?: string }> = [];
    w.deps.gptLiveVoice = {
      id: "gpt-live",
      model: "gpt-live-1.2",
      async *speakStream(input) {
        streamedTexts.push({ text: input.text, voice: input.voice });
        yield new Uint8Array(9600);
        yield new Uint8Array(9600);
      },
      async speakPcm(input) {
        streamedTexts.push({ text: input.text, voice: input.voice });
        return { pcm: new Uint8Array(19200), model: "gpt-live-1.2", voice: input.voice ?? "tempo", durationMs: 400 };
      },
      closeSession() {},
      closeAll() {},
    };
    const id = await join(w);
    await f.db
      .update(schema.meetingSessions)
      .set({ interactive: true, speechMode: "chain" })
      .where(eq(schema.meetingSessions.id, id));
    const out = await speakInMeeting(w.deps, await row(id), {
      text: "Faturamento subiu onze por cento.",
      kind: "answer",
    });
    expect(out.ok).toBe(true);
    expect(streamedTexts).toEqual([{ text: "Faturamento subiu onze por cento.", voice: "tempo" }]);
    const totalPcm = w.bridge.speechTurns[0]!.pcmChunks.reduce((s, c) => s + c.bytes.byteLength, 0);
    expect(totalPcm).toBe(19200);
    const [usage] = await f.db.select().from(schema.meetingUsage).where(eq(schema.meetingUsage.sessionId, id));
    expect(usage?.ttsCostNanoUsd).toBeGreaterThan(0);

    // Mic must NOT open when GPT-Live fails before emitting its first audio chunk
    const turnsBefore = w.bridge.speechTurns.length;
    w.deps.gptLiveVoice = {
      id: "gpt-live",
      model: "gpt-live-1.2",
      speakStream() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error("socket closed before audio");
              },
            };
          },
        };
      },
      async speakPcm() {
        throw new Error("socket closed before audio");
      },
      closeSession() {},
      closeAll() {},
    };
    const failed = await speakInMeeting(w.deps, await row(id), {
      text: "Essa falha antes do primeiro chunk.",
      kind: "answer",
    });
    expect(failed.ok).toBe(false);
    expect(w.bridge.speechTurns.length).toBe(turnsBefore);
  });

  test("multi-chunk utterance stitching coalesces a paused wake-call with the immediate follow-up request", async () => {
    let seenRequest = "";
    const w = await world({
      answer: (request) => {
        seenRequest = JSON.stringify(request.messages);
        return { chunks: ["O MRR fechou em 148 mil reais."] };
      },
    });
    w.deps.stitchWaitMs = 250;
    const id = await join(w);
    const s = await row(id);
    // Speaker says "Oi Doug" then pauses 80 ms before finishing the request!
    const p1 = onMeetingSegment(w.deps, s, { seq: 10, kind: "speech", text: "Oi Doug", speakerName: "Lucas" });
    await Bun.sleep(80);
    const p2 = onMeetingSegment(w.deps, s, {
      seq: 11,
      kind: "speech",
      text: "quanto fechou o MRR desse mês?",
      speakerName: "Lucas",
    });
    await Promise.all([p1, p2]);
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    // Stitched into ONE lookup turn instead of firing a premature greeting!
    expect(seenRequest).toContain("quanto fechou o MRR");
    expect(heard(w).at(-1)).toContain("148 mil reais");

    // 3-chunk split while participant is actively speaking holds past stitchWaitMs and stitches all 3 into ONE turn!
    seenRequest = "";
    w.bridge.setParticipantSpeaking(id, true, { speaker: "Lucas" });
    const q1 = onMeetingSegment(w.deps, s, {
      seq: 20,
      kind: "speech",
      text: "Opa, peraí Doug, rapidinho",
      speakerName: "Lucas",
    });
    await Bun.sleep(320); // longer than stitchWaitMs=250 — held because participantSpeaking=true!
    const q2 = onMeetingSegment(w.deps, s, {
      seq: 21,
      kind: "speech",
      text: "Antes das tarefas técnicas, já troca...",
      speakerName: "Lucas",
    });
    await Bun.sleep(100);
    w.bridge.setParticipantSpeaking(id, false, { silenceMs: 1200 });
    const q3 = onMeetingSegment(w.deps, s, {
      seq: 22,
      kind: "speech",
      text: "para a arte da Rosa.",
      speakerName: "Lucas",
    });
    await Promise.all([q1, q2, q3]);
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    expect(seenRequest).toContain("arte da Rosa");
  });

  test("pure backchannel is ignored; polite pause cue silences speech while keeping screen share", async () => {
    const w = await world();
    const id = await join(w);
    const s = await row(id);
    await f.db
      .update(schema.meetingSessions)
      .set({ followUpUntil: new Date(Date.now() + 30_000) })
      .where(eq(schema.meetingSessions.id, id));
    await says(w, id, "Uhum, show");
    await meetingAssistantIdle();
    expect(w.bridge.speechTurns).toHaveLength(0);
    // Polite pause cue during active speech yields cleanly without wiping screen share
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000 * 2 * 10) });
    let queued = 0;
    const push = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      queued += args[4].byteLength / 48;
      return { ...(await push(...args)), queuedMs: queued };
    };
    const speaking = speakInMeeting(w.deps, await row(id), { text: "Falando sobre o trimestre...", kind: "answer" });
    await until("speaking", () => w.bridge.speechTurns[0]?.pcmChunks.length);
    await says(w, id, "Espera um segundo");
    expect((await speaking).ok).toBe(false);
    expect(w.bridge.speechTurns[0]?.stopped).toBe(true);
    expect((await row(id)).followUpUntil).not.toBeNull();
  });

  test("screen-speech sync: meeting_share_screen `say` speaks immediately without doubling; switching screens cancels stale speech and stale holding lines", async () => {
    const rosaPng = await drawn("rosa-sync.png", [
      "-f",
      "lavfi",
      "-i",
      "color=c=magenta:s=640x360:d=1",
      "-frames:v",
      "1",
    ]);
    const sonyPng = await drawn("sony-sync.png", ["-f", "lavfi", "-i", "color=c=blue:s=640x360:d=1", "-frames:v", "1"]);
    let rosaId = "";
    const w = await world({
      answer: (request) =>
        toolResultOf(request)
          ? { chunks: ["Texto longo só pro chat que não deve repetir em voz alta."] }
          : {
              chunks: [],
              toolUses: [
                {
                  name: "meeting_share_screen",
                  input: {
                    source: "artifact",
                    artifactId: rosaId,
                    label: "Arte da Rosa",
                    say: "Tá na tela a Arte da Rosa da campanha Verão 2027.",
                  },
                },
              ],
            },
    });
    rosaId = (
      await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: "Arte da Rosa",
        name: "rosa.png",
        contentType: "image/png",
        channelId: f.general.id,
        bytes: rosaPng,
      } as never)
    ).id;
    const sonyId = (
      await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
        title: "Comercial Sony",
        name: "sony.png",
        contentType: "image/png",
        channelId: f.general.id,
        bytes: sonyPng,
      } as never)
    ).id;
    const id = await join(w);
    await asks(w, id, "Doug, mostra a Arte da Rosa");
    await drainOutbox(f.db, f.handlers);
    await meetingAssistantIdle();
    // `say` inside `meeting_share_screen` spoke cleanly AND did not double-speak the closing chat reply!
    expect(heard(w)).toContain("Tá na tela a Arte da Rosa da campanha Verão 2027.");
    expect(heard(w)).not.toContain("Texto longo só pro chat que não deve repetir em voz alta.");

    // Now simulate Rosa narrating a long line while Sony takes over the screen: Rosa's speech MUST be superseded immediately!
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000 * 2 * 20) });
    let queued = 0;
    const push = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      queued += args[4].byteLength / 48;
      return { ...(await push(...args)), queuedMs: queued };
    };
    const [rosaTurn] = await f.db.select().from(schema.meetingTurns).where(eq(schema.meetingTurns.sessionId, id));
    const currentRosaShareId = (await row(id)).screenShare?.shareId ?? null;
    const rosaSpeaking = speakInMeeting(w.deps, await row(id), {
      text: "Explicação demorada da Arte da Rosa que nunca deve vazar no Sony.",
      kind: "tool",
      turnId: rosaTurn!.id,
      screenShareId: currentRosaShareId,
    });
    await until("rosa speaking", () => w.bridge.speechTurns.at(-1)?.pcmChunks.length);
    // A queued holding line for an ALREADY-DONE turn must also be dropped as superseded!
    const staleHolding = speakInMeeting(w.deps, await row(id), {
      text: "Ah, pera aí, vou buscar esses dados...",
      kind: "holding",
      turnId: rosaTurn!.id,
    });
    // Switch screen to Sony for a new turn -> Rosa speech stops immediately AND stale holding is never spoken!
    const [sonyTurn] = await f.db
      .insert(schema.meetingTurns)
      .values({
        id: crypto.randomUUID(),
        orgId: f.org.id,
        sessionId: id,
        triggerSeq: 999,
        kind: "share_screen",
        request: "puxa o comercial do Sony",
      })
      .returning();
    const switched = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: sonyId,
      label: "Comercial Sony",
      turnId: sonyTurn!.id,
    });
    expect(switched.ok).toBe(true);
    expect(await rosaSpeaking).toMatchObject({ ok: false, reason: "superseded" });
    expect(await staleHolding).toMatchObject({ ok: false, reason: "superseded" });
    expect(heard(w)).not.toContain("Ah, pera aí, vou buscar esses dados...");
    await silenceAll(w, id);
  }, 15_000);

  test("Cloud Doug Wallet & Self-Host BYOK OpenAI key resolution, billing, cache isolation, and ElevenLabs fallback", async () => {
    const w = await world();
    // Switch speechMode to chain so external voice engines are permitted.
    await updateMeetingSettings(w.deps, f.owner.id, f.org.id, { speechMode: "chain" });
    w.deps.synthesizeSpeech = undefined;

    const usedKeys: string[] = [];
    const makeFakeGpt = (apiKey: string, failBeforeFirst = false): GptLiveVoice => ({
      id: "gpt-live",
      model: "gpt-live-1.2",
      async *speakStream() {
        usedKeys.push(apiKey);
        if (failBeforeFirst) throw new Error("ws connect failed");
        // 1 second of 24 kHz mono PCM16LE
        yield new Uint8Array(24_000 * 2);
      },
      async speakPcm() {
        usedKeys.push(apiKey);
        return { pcm: new Uint8Array(24_000 * 2), model: "gpt-live-1.2", voice: "tempo", durationMs: 1000 };
      },
      closeSession() {},
      closeAll() {},
    });

    // 1. Cloud with funded Doug Wallet (no org OpenAI key): uses house key and bills Doug Wallet.
    const charges: { orgId: string; service: string; costNanoUsd: number; key: string }[] = [];
    let walletStatus: "ready" | "empty" = "ready";
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-house-cloud-key",
      wallet: {
        ready: async () => walletStatus,
        charge: async (input) => {
          charges.push({ ...input, service: "gpt-live" });
        },
      },
      createVoice: (apiKey) => makeFakeGpt(apiKey),
    });
    const baseEleven = createFakeVoiceOut();
    w.deps.voiceOut = createMeteredMeetingVoiceOut(baseEleven, {
      ready: async () => walletStatus,
      charge: async (input) => {
        charges.push({ ...input, service: "tts" });
      },
    });

    const cloudFunded = await meetingSettingsView(w.deps, f.owner.id, f.org.id);
    expect(cloudFunded.voiceEngine).toBe("gpt-live");
    expect(cloudFunded.voicePaidBy).toBe("wallet");
    expect(cloudFunded.interactiveAvailable).toBe(true);

    const id = await join(w);
    const spokenCloud = await speakInMeeting(w.deps, await row(id), {
      text: "Oi pessoal, tudo bem?",
      kind: "greeting",
    });
    expect(spokenCloud.ok).toBe(true);
    expect(usedKeys).toEqual(["sk-house-cloud-key"]);
    expect(charges).toHaveLength(1);
    expect(charges[0]?.service).toBe("gpt-live");
    expect(charges[0]?.costNanoUsd).toBeGreaterThan(0);

    // 2. Cloud with EMPTY Doug Wallet and no own OpenAI key: refuses BOTH house GPT-Live and metered ElevenLabs
    // (even for a phrase previously cached by another org!).
    const { organization: otherOrg } = await createOrganization(f.db, f.owner.id, { name: "Unfunded Org" });
    await updateMeetingSettings(w.deps, f.owner.id, otherOrg.id, { speechMode: "chain" });
    walletStatus = "empty";
    const cloudEmpty = await meetingSettingsView(w.deps, f.owner.id, otherOrg.id);
    expect(cloudEmpty.voiceEngine).toBe("none");
    expect(cloudEmpty.voicePaidBy).toBe("none");
    expect(cloudEmpty.interactiveAvailable).toBe(false);

    const emptySpeak = await speakInMeeting(
      w.deps,
      { ...(await row(id)), orgId: otherOrg.id },
      { text: "Oi pessoal, tudo bem?", kind: "greeting" },
    );
    expect(emptySpeak).toEqual({ ok: false, reason: "no_voice" });
    expect(charges).toHaveLength(1);

    // 3. BYOK via workspace OpenAI `provider_credentials`: works EVEN when Doug Wallet is empty, with ZERO wallet debit!
    const credId = crypto.randomUUID();
    const sealedCred = await sealSecret(
      f.keyWrapper,
      "sk-org-own-openai-key-123456",
      `provider-credential|${otherOrg.id}|${credId}`,
    );
    await f.db.insert(schema.providerCredentials).values({
      id: credId,
      orgId: otherOrg.id,
      provider: "openai",
      label: "Minha OpenAI",
      keyHint: "3456",
      secretCiphertext: sealedCred.ciphertext,
      wrappedDataKey: sealedCred.wrappedDataKey,
      kekId: sealedCred.kekId,
    });
    const byokSettings = await meetingSettingsView(w.deps, f.owner.id, otherOrg.id);
    expect(byokSettings.voiceEngine).toBe("gpt-live");
    expect(byokSettings.voicePaidBy).toBe("own");
    expect(byokSettings.interactiveAvailable).toBe(true);
    const byokAccess = await w.deps.gptLiveVoiceFor.forOrg(otherOrg.id);
    expect(byokAccess?.paidBy).toBe("own");
    expect(byokAccess?.charge).toBeUndefined();

    // 4. BYOK via `live_voice_keys` takes priority over `provider_credentials` and house key.
    const sealedLv = await sealSecret(f.keyWrapper, "sk-org-live-voice-key-9999", `live-voice-key|${f.org.id}`);
    await f.db.insert(schema.liveVoiceKeys).values({
      orgId: f.org.id,
      ...sealedLv,
      keyHint: "9999",
      updatedBy: f.owner.id,
    });
    usedKeys.length = 0;
    const lvSpeak = await speakInMeeting(w.deps, await row(id), {
      text: "Agora usando minha chave OpenAI.",
      kind: "answer",
    });
    expect(lvSpeak.ok).toBe(true);
    expect(usedKeys).toEqual(["sk-org-live-voice-key-9999"]);
    expect(charges).toHaveLength(1); // still 1: zero wallet debit for BYOK!

    // 5. Self-Host with `LIVE_VOICE_OPENAI_KEY` and no Cloud wallet -> own, zero wallet requirement.
    const selfHostResolver = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-selfhost-env-key",
      wallet: null,
      createVoice: (apiKey) => makeFakeGpt(apiKey),
    });
    expect(await meetingVoiceInfo({ gptLiveVoiceFor: selfHostResolver }, f.org.id, "chain")).toEqual({
      engine: "gpt-live",
      paidBy: "own",
    });

    // 6. Self-Host with local_only -> zero external voice egress even when keys exist.
    expect(await meetingVoiceInfo({ gptLiveVoiceFor: selfHostResolver }, f.org.id, "local_only")).toEqual({
      engine: "none",
      paidBy: "none",
    });

    // 7. GPT-Live 1.2 WebSocket failure before first audio -> transparent fallback to ElevenLabs `voiceOut`!
    walletStatus = "ready";
    const wavBytes = await drawn("fallback.wav", ["-f", "lavfi", "-i", "sine=f=440:d=0.4", "-ar", "24000", "-ac", "1"]);
    const fallbackEleven = createFakeVoiceOut();
    const origSpeak = fallbackEleven.speak.bind(fallbackEleven);
    fallbackEleven.speak = async (input) => {
      await origSpeak(input);
      return { bytes: wavBytes, mimeType: "audio/wav" };
    };
    // Clear liveVoiceKeys for f.org so the broken house key is tried first and triggers fallback to ElevenLabs.
    await f.db.delete(schema.liveVoiceKeys).where(eq(schema.liveVoiceKeys.orgId, f.org.id));
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-broken-live",
      wallet: {
        ready: async () => "ready",
        charge: async (input) => {
          charges.push({ ...input, service: "gpt-live" });
        },
      },
      createVoice: (apiKey) => makeFakeGpt(apiKey, true),
    });
    w.deps.voiceOut = fallbackEleven;
    const fallbackSpeak = await speakInMeeting(w.deps, await row(id), {
      text: "Fallback automático funcionando.",
      kind: "answer",
    });
    expect(fallbackSpeak.ok).toBe(true);
    expect(fallbackEleven.spoken.some((s) => s.text.includes("Fallback automático"))).toBe(true);
    expect(charges).toHaveLength(1); // broken GPT-Live never charged!

    await silenceAll(w, id);
  }, 20_000);

  test("hardening: rapid 3x acoustic barge-ins stay responsive, and Chrome epoch reload mid-share reconciles cleanly", async () => {
    const w = await world();
    const id = await join(w);
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000 * 2 * 12) });
    let queued = 0;
    const origPush = w.bridge.media!.pushSpeechPcm.bind(w.bridge.media);
    w.bridge.media!.pushSpeechPcm = async (...args) => {
      queued += args[4].byteLength / 48;
      return { ...(await origPush(...args)), queuedMs: queued };
    };

    // 3 rapid consecutive acoustic barge-ins must never deadlock or leave speaking stuck.
    for (let i = 0; i < 3; i++) {
      queued = 0;
      const speaking = speakInMeeting(w.deps, await row(id), {
        text: `Resposta longa número ${i + 1} que será interrompida pelo participante.`,
        kind: "answer",
      });
      await until(
        `barge-in turn ${i}`,
        () => w.bridge.speechTurns.length === i + 1 && w.bridge.speechTurns[i]!.pcmChunks.length > 0,
      );
      await onMeetingBargeIn(w.deps, await row(id), w.bridge.speechTurns[i]!.turnId);
      const res = await speaking;
      expect(res.ok).toBe(false);
      expect((await row(id)).followUpUntil).not.toBeNull();
    }

    // Immediate next short utterance succeeds cleanly after 3 barge-ins.
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(12_000) });
    w.bridge.media!.pushSpeechPcm = origPush;
    expect((await speakInMeeting(w.deps, await row(id), { text: "Entendi, pode falar!", kind: "answer" })).ok).toBe(
      true,
    );

    // Chrome reload / epoch rotation during active screen share reconciles DB state and next share succeeds on new epoch!
    const imgBytes = await drawn("epoch-slide.png", [
      "-f",
      "lavfi",
      "-i",
      "color=c=green:s=640x360:d=1",
      "-frames:v",
      "1",
    ]);
    const art = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Slide Epoch",
      name: "epoch.png",
      contentType: "image/png",
      channelId: f.general.id,
      bytes: imgBytes,
    } as never);
    const started = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: art.id,
      label: "Slide Epoch",
    });
    expect(started.ok).toBe(true);
    expect((await row(id)).screenShare?.label).toBe("Slide Epoch");
    // Simulate Chrome tab reload (new worker epoch, screen stopped on old document).
    w.bridge.rotateEpoch(id, "epoch-reloaded-2");
    w.bridge.pushEvent(id, {
      kind: "media_state",
      epoch: "epoch-reloaded-2",
      channel: "screen",
      state: "ended",
      id: started.ok ? started.shareId : "x",
      reason: "device_lost",
    });
    await poll(w);
    expect((await row(id)).screenShare).toBeNull();
    // Next screen share automatically renews worker epoch and succeeds!
    const reshared = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: art.id,
      label: "Slide Pós-Reload",
    });
    expect(reshared.ok).toBe(true);
    expect((await row(id)).workerEpoch).toBe("epoch-reloaded-2");
    expect((await row(id)).screenShare?.label).toBe("Slide Pós-Reload");

    // Real MachineHub capture path (`desktop.session.start` + `desktop.capture`) + refusal of a person's connected Mac!
    const hubCalls: string[] = [];
    const vmMachineId = crypto.randomUUID();
    const macMachineId = crypto.randomUUID();
    await f.db.insert(schema.machines).values([
      {
        id: vmMachineId,
        orgId: f.org.id,
        name: "VM do Doug",
        kind: "managed",
        tokenHash: `vm-${vmMachineId}`,
        protocol: 25,
        executors: { mode: "system", desktop: { available: true } },
        access: { folders: [], tools: { claude: false, codex: false, commands: true, desktop: true, terminal: true } },
        lastSeenAt: new Date(),
      },
      {
        id: macMachineId,
        orgId: f.org.id,
        name: "Mac Pessoal",
        kind: "connected",
        tokenHash: `mac-${macMachineId}`,
        protocol: 25,
        executors: { desktop: { available: true } },
        access: { folders: [], tools: { claude: false, codex: false, commands: true, desktop: true, terminal: true } },
        lastSeenAt: new Date(),
      },
    ]);
    await grantScopes(f.db, f.org.id, w.doug.id, [{ connectionId: null, scope: "desktop:use" }]);
    await f.db.insert(schema.rightHandSeats).values({
      id: crypto.randomUUID(),
      orgId: f.org.id,
      userId: "shared",
    });
    await f.db.update(schema.agents).set({ machineId: vmMachineId }).where(eq(schema.agents.id, w.doug.id));
    w.deps.captureDesktop = undefined;
    w.deps.machines = {
      isLocal: (mid: string) => mid === vmMachineId || mid === macMachineId,
      call: async (_mid: string, req: { op: string }) => {
        hubCalls.push(req.op);
        if (req.op === "desktop.capture") return { data: Buffer.from(imgBytes).toString("base64") };
        return { ok: true };
      },
    } as unknown as MeetingDeps["machines"];

    const vmShare = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "vm_browser",
    });
    expect(vmShare.ok).toBe(true);
    // Honest labelling (Opus M2): full desktop capture is labeled "Computador do Doug", never mislabeled as browser-only!
    if (vmShare.ok) expect(vmShare.label).toBe("Computador do Doug");
    expect(hubCalls).toContain("desktop.session.start");
    expect(hubCalls).toContain("desktop.capture");

    // Remove the managed VM so only the personal connected Mac remains -> refused!
    await stopMeetingScreenShare(w.deps, await row(id));
    await f.db.update(schema.agents).set({ machineId: macMachineId }).where(eq(schema.agents.id, w.doug.id));
    await f.db.delete(schema.machines).where(eq(schema.machines.id, vmMachineId));
    const macRefused = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "vm_desktop",
    });
    expect(macRefused.ok).toBe(false);
    await silenceAll(w, id);
  }, 20_000);

  test("review regressions (Opus H1/H2/H4/H5/H6/M1 + Astra H2/H4/H5/H6/M4/M5/M6/M8)", async () => {
    // 1. Opus H1: talking over the holding phrase ("Podem ir falando aí!") must NOT cancel the running lookup turn!
    const w = await world({ answer: () => ({ chunks: ["O faturamento de dezembro fechou em R$ 482 mil."] }) });
    await updateMeetingSettings(w.deps, f.owner.id, f.org.id, { speechMode: "chain" });
    const id = await join(w);
    const holdingTurnId = crypto.randomUUID();
    await f.db.insert(schema.meetingTurns).values({
      id: holdingTurnId,
      orgId: f.org.id,
      sessionId: id,
      triggerSeq: 700,
      kind: "lookup",
      request: "qual o faturamento de dezembro?",
      status: "running",
    });
    const holdingUttId = crypto.randomUUID();
    await f.db.insert(schema.meetingUtterances).values({
      id: holdingUttId,
      orgId: f.org.id,
      sessionId: id,
      turnId: holdingTurnId,
      kind: "holding",
      text: "Pera aí, vou buscar, podem ir falando aí!",
      status: "speaking",
      startedAt: new Date(),
    });
    await onMeetingBargeIn(w.deps, await row(id), holdingUttId);
    await utteranceStopped(w.deps, id, holdingUttId, "cancelled", "barge_in");
    const [afterHoldingBarge] = await f.db
      .select({ status: schema.meetingTurns.status })
      .from(schema.meetingTurns)
      .where(eq(schema.meetingTurns.id, holdingTurnId));
    expect(afterHoldingBarge?.status).toBe("running");

    // 2. Opus H2 + Astra H5 + Opus H5: Cloud atomic hold, mid-stream failure still bills received bytes & releases hold,
    //    and a throwing startSpeech closes the peeked iterator in finally (zero socket leak!).
    const holds: string[] = [];
    const released: string[] = [];
    const billed: Array<{ key: string; costNanoUsd: number }> = [];
    let iterReturned = 0;
    const midFailVoice: GptLiveVoice = {
      id: "gpt-live",
      model: "gpt-live-1.2",
      speakStream() {
        let step = 0;
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                step++;
                if (step === 1) return { done: false, value: new Uint8Array(24_000 * 2) };
                if (step === 2) return { done: false, value: new Uint8Array(24_000 * 2) };
                throw new Error("mid-stream disconnect");
              },
              async return() {
                iterReturned++;
                return { done: true, value: undefined };
              },
            };
          },
        };
      },
      async speakPcm() {
        return { pcm: new Uint8Array(0), model: "gpt-live-1.2", voice: "tempo", durationMs: 0 };
      },
      closeSession() {},
      closeAll() {},
    };
    w.deps.synthesizeSpeech = undefined;
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-cloud-hold",
      wallet: {
        ready: async () => "ready",
        hold: async ({ id: hid }) => {
          holds.push(hid);
          return "held";
        },
        release: async (hid) => {
          released.push(hid);
        },
        charge: async ({ key, costNanoUsd }) => {
          billed.push({ key, costNanoUsd });
        },
      },
      createVoice: () => midFailVoice,
    });
    const midFail = await speakInMeeting(w.deps, await row(id), { text: "Testando falha no meio.", kind: "answer" });
    expect(midFail.ok).toBe(false);
    expect(holds).toHaveLength(1);
    expect(released).toEqual(holds);
    expect(billed).toHaveLength(1);
    expect(billed[0]!.costNanoUsd).toBeGreaterThan(0);
    expect(iterReturned).toBeGreaterThanOrEqual(1);

    // Throwing startSpeech after peeking first chunk MUST still return the iterator and release the hold!
    const origStartSpeech = w.bridge.media!.startSpeech.bind(w.bridge.media);
    w.bridge.media!.startSpeech = async () => {
      throw new Error("mic busy");
    };
    const beforeRet = iterReturned;
    const micErr = await speakInMeeting(w.deps, await row(id), { text: "Mic vai falhar.", kind: "answer" });
    expect(micErr.ok).toBe(false);
    expect(iterReturned).toBeGreaterThan(beforeRet);
    expect(released).toEqual(holds);
    w.bridge.media!.startSpeech = origStartSpeech;

    // 3. Astra H2 + Opus H4: undecryptable BYOK key refuses instead of silently billing wallet; working BYOK failing
    //    before audio NEVER falls back to wallet-metered ElevenLabs!
    const { organization: brokenOrg } = await createOrganization(f.db, f.owner.id, { name: "Broken BYOK Org" });
    await f.db.insert(schema.liveVoiceKeys).values({
      orgId: brokenOrg.id,
      ciphertext: "corrupted-not-valid",
      wrappedDataKey: "corrupted-wdk",
      kekId: "missing-kek",
      keyHint: "0000",
      updatedBy: f.owner.id,
    });
    const billedBeforeBroken = billed.length;
    expect(await w.deps.gptLiveVoiceFor.paidByFor(brokenOrg.id)).toBe("none");
    expect(await w.deps.gptLiveVoiceFor.forOrg(brokenOrg.id)).toBeNull();
    expect(billed.length).toBe(billedBeforeBroken);

    // Working BYOK failing before first audio must NOT fall back to ElevenLabs / Doug Wallet.
    const { organization: byokFailOrg } = await createOrganization(f.db, f.owner.id, { name: "BYOK Fail Org" });
    const sealedByok = await sealSecret(f.keyWrapper, "sk-byok-quota-exceeded", `live-voice-key|${byokFailOrg.id}`);
    await f.db.insert(schema.liveVoiceKeys).values({
      orgId: byokFailOrg.id,
      ...sealedByok,
      keyHint: "ceed",
      updatedBy: f.owner.id,
    });
    const baseEleven = createFakeVoiceOut();
    const elevenCharges: string[] = [];
    const meteredEleven = createMeteredMeetingVoiceOut(baseEleven, {
      ready: async () => "ready",
      charge: async ({ key }) => {
        elevenCharges.push(key);
      },
    });
    // Astra M6: direct Cloud metered ElevenLabs refuses non-recommended custom voice IDs!
    await expect(meteredEleven.speak({ voice: "customPrivateVoice1234", text: "Oi", orgId: f.org.id })).rejects.toThrow(
      /recommended/i,
    );

    w.deps.voiceOut = meteredEleven;
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-cloud-hold",
      wallet: {
        ready: async () => "ready",
        charge: async ({ key, costNanoUsd }) => {
          billed.push({ key, costNanoUsd });
        },
      },
      createVoice: () => ({
        id: "gpt-live",
        model: "gpt-live-1.2",
        speakStream() {
          return {
            [Symbol.asyncIterator]() {
              return {
                async next() {
                  throw new Error("insufficient_quota");
                },
              };
            },
          };
        },
        async speakPcm() {
          throw new Error("insufficient_quota");
        },
        closeSession() {},
        closeAll() {},
      }),
    });
    const byokFailRes = await speakInMeeting(
      w.deps,
      { ...(await row(id)), orgId: byokFailOrg.id },
      { text: "Minha chave estourou cota.", kind: "answer" },
    );
    expect(byokFailRes.ok).toBe(false);
    expect(baseEleven.spoken).toHaveLength(0);
    expect(elevenCharges).toHaveLength(0);

    // 4. Astra M5: drainPlayback honors authoritative worker `lastSpeech: failed/device_lost` instead of marking spoken!
    w.deps.synthesizeSpeech = async () => ({ pcm: new Uint8Array(24_000) });
    const origStatus = w.bridge.media!.mediaStatus.bind(w.bridge.media);
    w.bridge.media!.mediaStatus = async (wu, sid) => {
      const s = await origStatus(wu, sid);
      return {
        ...s,
        activeSpeechId: null,
        lastSpeech: s.lastSpeech ? { ...s.lastSpeech, state: "failed", reason: "device_lost" } : null,
      };
    };
    const lostSpeak = await speakInMeeting(w.deps, await row(id), { text: "Cortado pelo host.", kind: "answer" });
    expect(lostSpeak.ok).toBe(false);
    w.bridge.media!.mediaStatus = origStatus;

    // 5. Opus H6: a cancelled screen-share turn must never go live!
    const cancelledTurnId = crypto.randomUUID();
    await f.db.insert(schema.meetingTurns).values({
      id: cancelledTurnId,
      orgId: f.org.id,
      sessionId: id,
      triggerSeq: 701,
      kind: "share_screen",
      request: "mostra arte A",
      status: "cancelled",
      finishedAt: new Date(),
    });
    const artBytes = await drawn("cancelled-art.png", [
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=320x180:d=1",
      "-frames:v",
      "1",
    ]);
    const artA = await createFileArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Arte A Cancelada",
      name: "a.png",
      contentType: "image/png",
      channelId: f.general.id,
      bytes: artBytes,
    } as never);
    const supersededShare = await startMeetingScreenShare(w.deps, {
      session: await row(id),
      source: "artifact",
      artifactId: artA.id,
      turnId: cancelledTurnId,
    });
    expect(supersededShare).toMatchObject({ ok: false, reason: "superseded" });
    expect((await row(id)).screenShare).toBeNull();

    // 6. Astra M8: `local_only` with ONLY a cloud STT engine (no local engine) refuses admission cleanly!
    const { organization: localOrg } = await createOrganization(f.db, f.owner.id, { name: "Local Only Org" });
    const cloudOnlyDeps = {
      ...w.deps,
      speech: {
        chain: () => [
          {
            id: "groq",
            model: "whisper-large-v3-turbo",
            nanoUsdPerHour: 40_000_000,
            async transcribe() {
              return { text: "" };
            },
          },
        ],
      },
    } as unknown as MeetingDeps;
    await updateMeetingSettings(cloudOnlyDeps, f.owner.id, localOrg.id, { speechMode: "local_only" });
    await expect(
      startMeetingSession(cloudOnlyDeps, {
        orgId: localOrg.id,
        userId: f.owner.id,
        meetingUrl: "https://meet.google.com/loc-only-err",
        source: "ui",
      }),
    ).rejects.toThrow(/local/i);

    await silenceAll(w, id);
  }, 20_000);

  test("deduplicates resolveOwnOpenAiKey and readMeetingSession within one live utterance while re-checking queued turns", async () => {
    const w = await world();
    await updateMeetingSettings(w.deps, f.owner.id, f.org.id, { speechMode: "chain" });
    const id = await join(w);
    const sealed = await sealSecret(f.keyWrapper, "sk-dedup-byok-1234", `live-voice-key|${f.org.id}`);
    await f.db.insert(schema.liveVoiceKeys).values({
      orgId: f.org.id,
      ...sealed,
      keyHint: "1234",
      updatedBy: f.owner.id,
    });
    w.deps.synthesizeSpeech = undefined;
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      createVoice: () => ({
        id: "gpt-live",
        model: "gpt-live-1.2",
        async *speakStream() {
          yield new Uint8Array(24_000);
        },
        async speakPcm() {
          return { pcm: new Uint8Array(24_000), model: "gpt-live-1.2", voice: "tempo", durationMs: 500 };
        },
        closeSession() {},
        closeAll() {},
      }),
    });

    const sessionRow = await row(id);
    const queries: string[] = [];
    const client = (f.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const orig = client.query.bind(client);
    client.query = async (text: unknown, ...rest: unknown[]) => {
      queries.push(typeof text === "string" ? text : String((text as { text?: string })?.text ?? ""));
      return orig(text, ...rest);
    };
    try {
      const res = await speakInMeeting(w.deps, sessionRow, { text: "Oi pessoal!", kind: "holding" });
      expect(res.ok).toBe(true);
      const lvLookups = queries.filter((q) => q.includes("live_voice_keys"));
      const sessionSelects = queries.filter((q) => q.includes("select ") && q.includes("meeting_sessions"));
      // Single utterance turn resolves own OpenAI key ONCE (not twice across availability + synthesis).
      expect(lvLookups).toHaveLength(1);
      // Holding utterance reuses freshly read session across floor/startLine and skips post-playback screenShare read.
      expect(sessionSelects.length).toBeLessThanOrEqual(4);
    } finally {
      client.query = orig;
    }

    // Queued utterance behind an active line must still re-check key/wallet availability when its turn starts.
    let walletReady: "ready" | "empty" = "ready";
    await f.db.delete(schema.liveVoiceKeys).where(eq(schema.liveVoiceKeys.orgId, f.org.id));
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let callsCount = 0;
    w.deps.gptLiveVoiceFor = createMeetingGptLiveResolver({
      db: f.db,
      keyWrappers: [f.keyWrapper],
      houseApiKey: "sk-house-queued",
      wallet: {
        ready: async () => walletReady,
        charge: async () => {},
      },
      createVoice: () => ({
        id: "gpt-live",
        model: "gpt-live-1.2",
        async *speakStream() {
          callsCount++;
          if (callsCount === 1) await firstGate;
          yield new Uint8Array(24_000);
        },
        async speakPcm() {
          return { pcm: new Uint8Array(24_000), model: "gpt-live-1.2", voice: "tempo", durationMs: 500 };
        },
        closeSession() {},
        closeAll() {},
      }),
    });
    const first = speakInMeeting(w.deps, await row(id), { text: "Primeira linha.", kind: "answer" });
    const second = speakInMeeting(w.deps, await row(id), { text: "Segunda linha.", kind: "answer" });
    // Drain wallet while second is queued behind first: second must NOT reuse stale wallet access.
    await until("first line entered speakStream", () => callsCount === 1);
    walletReady = "empty";
    releaseFirst();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(false);
    await silenceAll(w, id);
  }, 20_000);
});
