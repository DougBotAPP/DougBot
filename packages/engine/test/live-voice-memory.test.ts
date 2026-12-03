import { afterEach, describe, expect, test } from "bun:test";
import { userTopic } from "@dougbot/adapters";
import { and, eq, schema, sql } from "@dougbot/db";
import {
  addLiveLines,
  agentCallInstructions,
  askFromLiveRoom,
  callInstructions,
  endLiveRoom,
  fileForModel,
  headAndTail,
  houseSessionUpdate,
  INLINE_TRANSCRIPT_CHARS,
  joinLiveRoom,
  LIVE_LINE_CHARS,
  LIVE_ROOM_MAX_LINES,
  type LiveVoiceDeps,
  MAX_MESSAGE_LENGTH,
  postCallSummary,
  postPersonMessage,
  saveLiveVoiceKey,
  splitSaid,
  spokenDelegationReply,
  startLiveSession,
} from "../src";
import { type Fixture, setup } from "./fixtures";

/**
 * What a live voice call leaves behind and says aloud (docs/adr/doug-0006-live-voice.md, addendum 2026-12-03): no part of
 * a long call is dropped, and something written stays in the chat with the voice only confirming it.
 */

let f: Fixture;
const answering: ReturnType<typeof setTimeout>[] = [];
afterEach(async () => {
  for (const timer of answering.splice(0)) clearTimeout(timer);
  await f?.close();
  f = undefined as unknown as Fixture;
});

type Posted = { body: string; meta: Record<string, unknown>; attachments: string[]; id: string };

/** Deps whose messages go through `postPersonMessage`, as the server wires them, with files kept in memory. */
function deps(posted: Posted[], extra: Partial<LiveVoiceDeps> = {}): LiveVoiceDeps {
  return {
    db: f.db,
    pubsub: f.pubsub,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    artifacts: f.artifactDeps,
    fetch: (async (url: string | URL) =>
      String(url).endsWith("/live/sessions")
        ? Response.json({ session: { id: "sess_1" }, transport: { sdp: "v=0 answer" } }, { status: 201 })
        : Response.json({ id: "gpt-live-1" })) as unknown as typeof globalThis.fetch,
    postMessage: async (userId, orgId, channelId, body, meta, attachments) => {
      const message = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, userId, orgId, channelId, {
        body,
        meta,
        attachments,
      });
      posted.push({ body, meta, attachments: attachments ?? [], id: message.id });
      return message;
    },
    ...extra,
  };
}

/** The agent posts in #general after `ms`, as its run would; one still due when the test ends is dropped. */
function agentSays(ms: number, body: string, meta: Record<string, unknown> = {}) {
  answering.push(
    setTimeout(async () => {
      await f.db.insert(schema.messages).values({
        id: Bun.randomUUIDv7(),
        orgId: f.org.id,
        channelId: f.general.id,
        authorType: "agent",
        authorAgentId: f.agent.id,
        body,
        meta,
      });
    }, ms),
  );
}

const brain = () => ({ orgId: f.org.id, userId: f.owner.id, channelId: f.general.id, agentId: f.agent.id });

/** A call far past what goes in a message: its first, middle and last turns can be told apart. */
function longCall(turns = 500) {
  const filler = "vamos falar do cronograma e do orçamento com calma ".repeat(3);
  return Array.from({ length: turns }, (_, i) => ({
    who: i % 2 ? ("agent" as const) : ("person" as const),
    text:
      i === 0
        ? `COMEÇO-DA-CHAMADA ${filler}`
        : i === turns / 2
          ? `MEIO-DA-CHAMADA ${filler}`
          : i === turns - 1
            ? `FIM-DA-CHAMADA ${filler}`
            : `turno ${i} ${filler}`,
  }));
}

async function fileText(artifactId: string) {
  const read = await fileForModel(
    f.artifactDeps,
    { type: "agent", agentId: f.agent.id, channelId: f.general.id },
    f.org.id,
    artifactId,
  );
  return read.text ?? "";
}

describe("a long call keeps its whole transcript", () => {
  test("a call with one agent: saved whole as a file of the conversation, quoted from both ends", async () => {
    f = await setup();
    const posted: Posted[] = [];
    const lines = longCall();
    await postCallSummary(deps(posted), brain(), "session-1", lines, Date.now() - 55 * 60_000);

    expect(posted).toHaveLength(1);
    const [summary] = posted;
    if (!summary) throw new Error("no summary");
    const [artifactId] = summary.attachments;
    if (!artifactId) throw new Error("no file");
    const [artifact] = await f.db.select().from(schema.artifacts).where(eq(schema.artifacts.id, artifactId));
    expect(artifact).toMatchObject({ orgId: f.org.id, channelId: f.general.id, kind: "file" });
    expect(artifact?.title).toStartWith(`Transcrição da ligação com ${f.agent.name} · `);

    // The file the agent opens has every turn.
    const text = await fileText(artifactId);
    for (const line of lines) expect(text).toContain(line.text.trim());

    // The message: both ends, where the rest is, and to read it all first.
    expect(summary.body).toStartWith(`@${f.agent.handle} a ligação terminou. Mande o resumo`);
    expect(summary.body).toContain("COMEÇO-DA-CHAMADA");
    expect(summary.body).toContain("FIM-DA-CHAMADA");
    expect(summary.body).not.toContain("MEIO-DA-CHAMADA");
    expect(summary.body).toContain(`«${artifact?.title}» (artifact ${artifactId})`);
    expect(summary.body).toContain("leia o arquivo inteiro com read_artifact");
    expect(summary.body).toContain("caracteres do meio não aparecem nesta mensagem");
    expect(summary.body.length).toBeLessThan(INLINE_TRANSCRIPT_CHARS + 1500);
    // The file's card is on the message, so later turns of the conversation still name it.
    const [message] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, summary.id));
    expect(message?.meta).toMatchObject({ callSummary: true, artifacts: [{ id: artifactId, title: artifact?.title }] });
  });

  test("a short call stays whole in the message, with no file", async () => {
    f = await setup();
    const posted: Posted[] = [];
    await postCallSummary(
      deps(posted),
      brain(),
      "session-2",
      [
        { who: "person", text: "Qual o prazo?" },
        { who: "agent", text: "Sexta." },
      ],
      Date.now(),
    );
    expect(posted[0]?.attachments).toEqual([]);
    expect(posted[0]?.body).toContain("Qual o prazo?");
    expect(posted[0]?.body).toContain(`**${f.agent.name}:** Sexta.`);
    expect(posted[0]?.body).not.toContain("artifact");
    expect(await f.db.select().from(schema.artifacts)).toEqual([]);
  });

  test("with nowhere to save a file, every word goes in the message while it fits", async () => {
    f = await setup();
    const posted: Posted[] = [];
    const lines = longCall(400);
    await postCallSummary(deps(posted, { artifacts: undefined }), brain(), "session-3", lines, Date.now());
    const body = posted[0]?.body ?? "";
    expect(body.length).toBeGreaterThan(INLINE_TRANSCRIPT_CHARS);
    for (const mark of ["COMEÇO-DA-CHAMADA", "MEIO-DA-CHAMADA", "FIM-DA-CHAMADA"]) expect(body).toContain(mark);
  });

  test("past a whole message and with no file, the beginning and the end both stay, and it says so", async () => {
    f = await setup();
    const posted: Posted[] = [];
    await postCallSummary(deps(posted, { artifacts: undefined }), brain(), "session-4", longCall(1000), Date.now());
    const body = posted[0]?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(body).toContain("COMEÇO-DA-CHAMADA");
    expect(body).toContain("FIM-DA-CHAMADA");
    expect(body).toContain("não pôde ser salvo");
  });

  test("a file that can't be saved leaves the words in the message, and the failure in the log", async () => {
    f = await setup();
    const posted: Posted[] = [];
    const warned: string[] = [];
    const broken = {
      ...f.artifactDeps,
      blobs: {
        forOrg: async () => {
          throw new Error("storage is down");
        },
      } as unknown as typeof f.artifactDeps.blobs,
    };
    const d = deps(posted, { artifacts: broken, log: { info: () => {}, warn: (m) => warned.push(m) } });
    await postCallSummary(d, brain(), "session-5", longCall(400), Date.now());
    expect(posted[0]?.attachments).toEqual([]);
    expect(posted[0]?.body).toContain("MEIO-DA-CHAMADA");
    expect(warned).toHaveLength(1);
  });

  test("an agent that can't open files gets every word in the message, and people still get the file", async () => {
    f = await setup();
    await f.db
      .delete(schema.agentScopes)
      .where(and(eq(schema.agentScopes.agentId, f.agent.id), eq(schema.agentScopes.scope, "drive:read")));
    const posted: Posted[] = [];
    await postCallSummary(deps(posted), brain(), "session-6", longCall(400), Date.now());
    expect(posted[0]?.attachments).toHaveLength(1);
    expect(posted[0]?.body).toContain("MEIO-DA-CHAMADA");
  });

  test("a long voice room: the same, with the whole meeting in the file", async () => {
    f = await setup();
    const posted: Posted[] = [];
    const d = deps(posted);
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, "sk-proj-live-voice-test-key-9f3c");
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [f.agent.id] });
    const lines = longCall(300).map((l) => ({
      who: l.who === "agent" ? { type: "agent" as const, id: f.agent.id } : { type: "person" as const, id: f.owner.id },
      text: l.text,
    }));
    for (let i = 0; i < lines.length; i += 20)
      await addLiveLines(d, f.owner.id, f.org.id, room.id, lines.slice(i, i + 20));
    await endLiveRoom(d, f.owner.id, f.org.id, room.id);

    const notes = posted.at(-1);
    if (!notes) throw new Error("no notes");
    const [artifactId] = notes.attachments;
    if (!artifactId) throw new Error("no file");
    const text = await fileText(artifactId);
    for (const line of lines) expect(text).toContain(line.text.trim());
    expect(notes.body).toContain("a reunião de voz terminou");
    expect(notes.body).toContain("COMEÇO-DA-CHAMADA");
    expect(notes.body).toContain("FIM-DA-CHAMADA");
    expect(notes.body).toContain(`(artifact ${artifactId})`);
    expect(notes.body.length).toBeLessThan(INLINE_TRANSCRIPT_CHARS + 1500);
    const [done] = await f.db.select().from(schema.liveVoiceRooms);
    expect(done?.reportMessageId).toBe(notes.id);
  });

  test("speech without a pause is kept whole, in pieces", async () => {
    f = await setup();
    const d = deps([]);
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [] });
    const monologue = Array.from({ length: 900 }, (_, i) => `palavra${i}`).join(" ");
    expect(monologue.length).toBeGreaterThan(LIVE_LINE_CHARS * 3);
    await addLiveLines(d, f.owner.id, f.org.id, room.id, [
      { who: { type: "person", id: f.owner.id }, text: monologue },
    ]);
    const [row] = await f.db.select().from(schema.liveVoiceRooms);
    expect(row?.lines.every((l) => l.text.length <= LIVE_LINE_CHARS)).toBe(true);
    expect(row?.lines.map((l) => l.text).join(" ")).toBe(monologue);
  });

  test("thousands of lines lose nothing; only past the cap does the middle go, never the beginning", async () => {
    f = await setup();
    const d = deps([]);
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [] });
    const say = (text: string) =>
      addLiveLines(d, f.owner.id, f.org.id, room.id, [{ who: { type: "person", id: f.owner.id }, text }]);
    const fill = (count: number) =>
      f.db
        .update(schema.liveVoiceRooms)
        .set({
          lines: sql`(select jsonb_agg(jsonb_build_object('at', '2026-12-03T00:00:00Z', 'who', jsonb_build_object('type', 'person', 'id', ${f.owner.id}::text), 'text', 'linha ' || n) order by n) from generate_series(0, ${count - 1}::int) n)`,
        })
        .where(eq(schema.liveVoiceRooms.id, room.id));
    const texts = async () => (await f.db.select().from(schema.liveVoiceRooms))[0]?.lines.map((l) => l.text) ?? [];

    await fill(3500);
    await say("depois das três mil");
    let kept = await texts();
    expect(kept).toHaveLength(3501);
    expect(kept[0]).toBe("linha 0");

    await fill(LIVE_ROOM_MAX_LINES);
    await say("a última");
    kept = await texts();
    expect(kept).toHaveLength(LIVE_ROOM_MAX_LINES);
    expect(kept[0]).toBe("linha 0");
    expect(kept[4999]).toBe("linha 4999");
    expect(kept[5000]).toBe("linha 5001");
    expect(kept.at(-1)).toBe("a última");
  });

  /** No half of a character: it comes back the same from UTF-8. */
  const whole = (text: string) => new TextDecoder().decode(new TextEncoder().encode(text)) === text;

  test("cutting a transcript keeps its two ends and counts the rest, never half a character", () => {
    const text = Array.from({ length: 200 }, (_, i) => `**Ana:** fala ${i} 😀`).join("\n");
    const { head, tail, omitted } = headAndTail(text, 1000);
    expect(head).toStartWith("**Ana:** fala 0 ");
    expect(tail).toEndWith("fala 199 😀");
    expect(head.length + tail.length + omitted).toBe(text.length);
    const solid = "😀".repeat(1000);
    const cut = headAndTail(solid, 501);
    expect(whole(cut.head) && whole(cut.tail)).toBe(true);
    const pieces = splitSaid(solid, 15);
    expect(pieces.every((p) => whole(p) && p.length <= 15)).toBe(true);
    expect(pieces.join("")).toBe(solid);
  });
});

const said = (body: string, meta: Record<string, unknown> | null = null) => ({ body, meta });

describe("what the voice says of an answer in the chat", () => {
  test("a short factual answer is told as it is", () => {
    expect(spokenDelegationReply([said("Vendemos **R$ 12 mil** essa semana.")])).toBe(
      "Vendemos R$ 12 mil essa semana.",
    );
    const few = "Três opções:\n- segunda\n- terça\n- quarta";
    expect(spokenDelegationReply([said(few)])).toBe("Três opções:\nsegunda\nterça\nquarta");
  });

  test("code is never read out: the voice confirms it is in the chat", () => {
    const cue = spokenDelegationReply([said("Fiz a função.\n```ts\nexport const segredoDoCodigo = 1;\n```")]);
    expect(cue).toContain("first person");
    expect(cue).toContain("Done, I put it in the chat");
    expect(cue).toContain("the code");
    expect(cue).toContain("Fiz a função.");
    expect(cue).not.toContain("segredoDoCodigo");
  });

  test("a long or structured draft is confirmed with a sentence, never recited", () => {
    const long = `Segue o texto para o site.\n\n${"Nossa empresa acredita em fazer bem feito. ".repeat(60)}FINAL-DO-TEXTO`;
    const cue = spokenDelegationReply([said(long)]);
    expect(cue).toContain("the written text");
    expect(cue).toContain("Segue o texto para o site.");
    expect(cue).not.toContain("FINAL-DO-TEXTO");
    expect(cue.length).toBeLessThan(1000);

    const email =
      "Aqui está o rascunho:\n\n> Oi João,\n> podemos remarcar para sexta?\n> Abraço, ASSINATURA-NO-RASCUNHO";
    const draft = spokenDelegationReply([said(email)]);
    expect(draft).toContain("the written text");
    expect(draft).not.toContain("ASSINATURA-NO-RASCUNHO");
    expect(spokenDelegationReply([said("Assunto: Reunião\n\nOi João, tudo bem?")])).toContain("the written text");
    const list = `Plano:\n${[1, 2, 3, 4, 5, 6].map((n) => `${n}. passo ${n}`).join("\n")}`;
    expect(spokenDelegationReply([said(list)])).toContain("the written text");
  });

  test("a file, a live block or result cards: named, and confirmed", () => {
    const cue = spokenDelegationReply([said("Pronto.", { artifacts: [{ id: "x", title: "Proposta Aurora" }] })]);
    expect(cue).toContain("the file «Proposta Aurora»");
    expect(cue).toContain("Confirm it");
    // A file with no words at all is an answer too.
    expect(spokenDelegationReply([said("", { artifacts: [{ id: "y", title: "Simulador" }] })])).toContain(
      "«Simulador»",
    );
    expect(spokenDelegationReply([said("Achei.", { cards: [{ id: "p1" }] })])).toContain("cards with the results");
  });

  test("what waits for the person is said to be waiting, and a question is asked aloud", () => {
    const approval = spokenDelegationReply([
      said("Approval needed", { approvalId: "a1", bodyParams: { title: "Enviar e-mail ao João" } }),
    ]);
    expect(approval).toContain("an approval request «Enviar e-mail ao João»");
    expect(approval).toContain("isn't done until they answer");
    expect(approval).not.toContain("I put this in our chat");
    expect(spokenDelegationReply([said("Qual das duas datas?", { questionId: "q1" })])).toContain(
      "Ask it briefly: Qual das duas datas?",
    );
    expect(spokenDelegationReply([said("Asked for a key", { secretRequestId: "s1" })])).toContain(
      "a card asking for a key",
    );
    expect(spokenDelegationReply([said("Conecte o Gmail", { actionCard: { kind: "connect_app" } })])).toContain(
      "a card with a button",
    );
  });

  test("on a call with one agent, the line said on the way isn't the answer; the draft is only confirmed", async () => {
    f = await setup();
    const sent: { type: string; content?: string }[] = [];
    let emit: (event: object) => void = () => {};
    const posted: Posted[] = [];
    const d = deps(posted, {
      openSideband: (_url, _key, on) => {
        emit = (event) => on.message(JSON.stringify(event));
        return { send: (data) => sent.push(JSON.parse(data)), close: () => {} };
      },
      postMessage: async () => {
        agentSays(200, "Já vou escrever.", { sayNow: {} });
        // Well past the quiet time that would end the wait on the first line.
        agentSays(7000, "```\nOi João, RASCUNHO-COMPLETO\n```");
        return { id: Bun.randomUUIDv7() };
      },
    });
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, "sk-proj-live-voice-test-key-9f3c");
    await startLiveSession(d, f.owner.id, f.org.id, {
      kind: "agent",
      sdp: "v=0",
      agentId: f.agent.id,
      channelId: f.general.id,
    });
    emit({ type: "session.input_transcript.delta", delta: "Escreve um e-mail pro João" });
    emit({ type: "session.delegation.created", delegation: { id: "item_1", target: "client" } });
    const until = Date.now() + 20_000;
    while (!sent.some((e) => e.type === "session.commentary.append") && Date.now() < until)
      await new Promise((r) => setTimeout(r, 100));
    const told = sent.find((e) => e.type === "session.commentary.append")?.content ?? "";
    expect(told).toContain("the code");
    expect(told).toContain("first person");
    expect(told).not.toContain("RASCUNHO-COMPLETO");
    expect(told).not.toContain("Já vou escrever");
  }, 30_000);

  test("in a room, the host gets the confirmation instead of the draft", async () => {
    f = await setup();
    const d = deps([], {
      postMessage: async () => {
        agentSays(200, "Fiz o contrato.", { artifacts: [{ id: Bun.randomUUIDv7(), title: "Contrato" }] });
        return { id: Bun.randomUUIDv7() };
      },
    });
    await saveLiveVoiceKey(d, f.owner.id, f.org.id, "sk-proj-live-voice-test-key-9f3c");
    const events: { type: string; text?: string }[] = [];
    f.pubsub.subscribe(userTopic(f.org.id, f.owner.id), (e) => events.push(e as { type: string; text?: string }));
    const room = await joinLiveRoom(d, f.owner.id, f.org.id, f.general.id, { agentIds: [f.agent.id] });
    await askFromLiveRoom(d, f.owner.id, f.org.id, room.id, {
      agentId: f.agent.id,
      ask: "Escreve o contrato",
      delegationId: "item_2",
    });
    const until = Date.now() + 15_000;
    while (!events.some((e) => e.type === "live.answer") && Date.now() < until)
      await new Promise((r) => setTimeout(r, 200));
    const answer = events.find((e) => e.type === "live.answer");
    expect(answer?.text).toContain("the file «Contrato»");
    expect(answer?.text).toContain("first person");
  }, 30_000);
});

describe("what the voice is told about writing", () => {
  const agent = { id: "a", name: "Ana", role: "", instructions: "" };
  const base = { agent, orgName: "Café Aurora", orgContext: "", recent: [], language: "pt-BR" };

  test("on GPT-Live and the house voice: hand it to the chat, then confirm in the first person", () => {
    const one = agentCallInstructions({ ...base, person: "Bia" });
    const meeting = callInstructions({
      ...base,
      others: [],
      people: ["Bia"],
      channel: null,
      callSoFar: [],
      host: true,
    });
    for (const text of [one, meeting]) {
      expect(text).toContain("# Anything written goes in the chat");
      expect(text).toContain("delegate it right away");
      expect(text).toContain("Never dictate, recite or read out");
      expect(text).toContain("in the first person");
      expect(text).toContain("Pronto, deixei o rascunho no chat pra você");
    }
    const house = JSON.stringify(
      houseSessionUpdate({ instructions: one, voice: "v", language: "pt-BR", delegate: true, speakFirst: true }),
    );
    expect(house).toContain("write, draft or leave a text, an email, a message, code, a list or a document");
    expect(house).toContain("never dictated or recited aloud");
    expect(house).toContain("confirm briefly in the first person");
  });
});
