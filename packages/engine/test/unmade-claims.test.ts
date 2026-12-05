import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@dougbot/db";
import { serverText } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import {
  createInvitation,
  createJobHandlers,
  createSetupToolSource,
  decideWorkspaceAction,
  drainOutbox,
  openPersonAgentDm,
  postPersonMessage,
  RIGHT_HAND,
  WORKSPACE_ACTION_TOOL,
} from "../src";
import { insertMessage } from "../src/messages";
import { writeCard } from "../src/team-proposals";
import { heldToTruth, holdUnmadeClaims, type Unmade, unmadeOf } from "../src/unmade-claims";
import { offerWorkspaceAction, workspaceAction } from "../src/workspace-actions";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

/**
 * A server whose workers answer each email at once as failed, or one that sends none at all. Read after `setup`, which
 * makes the database its workers write to.
 */
const server = (mail: "sent" | "failed") => ({
  publicUrl: "https://agentes.test",
  email: {
    delivers: true,
    waitMs: 2000,
    wake: () =>
      void f.db
        .update(schema.outbox)
        .set(mail === "sent" ? { status: "done" } : { status: "failed", lastError: "SMTP send failed: 535" })
        .where(eq(schema.outbox.kind, "email.send"))
        .then(() => {}),
  },
});

/** The Doug answers `ask` in pt-BR: one `workspace_action` call with `input`, then `reply`. */
async function doug(ask: string, input: Record<string, unknown>, reply: string, mail: "sent" | "failed" = "sent") {
  f = await setup({
    rightHand: true,
    toolSources: [createSetupToolSource({ server: server(mail) })],
    reply: (_req, n) =>
      n === 1 ? { chunks: [], toolUses: [{ name: WORKSPACE_ACTION_TOOL, input }] } : { chunks: [reply] },
  });
  await f.db.update(schema.users).set({ locale: "pt-BR" }).where(eq(schema.users.id, f.owner.id));
  const [lodi] = await f.db
    .select()
    .from(schema.agents)
    .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
  if (!lodi) throw new Error("no right hand");
  return {
    run: async (before?: () => Promise<unknown>) => {
      await before?.();
      const dm = await openPersonAgentDm(f.db, f.org.id, f.owner.id, lodi.id);
      const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, dm.id, {
        body: ask,
      });
      await drainOutbox(f.db, createJobHandlers(f.jobDeps));
      const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
      if (!run) throw new Error("no run");
      const said = await f.db
        .select()
        .from(schema.messages)
        .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.agentRunId, run.id)))
        .orderBy(schema.messages.createdAt);
      const card = said.find((m) => m.meta.actionCard);
      const replies = said.filter((m) => !m.meta.actionCard);
      return { run, card, reply: replies.map((m) => m.body).join("\n") };
    },
  };
}

const INVITE = { action: "invite_people", input: { emails: ["diego@prova15.test"] }, why: "Convidar Diego" };
const WAITING = serverText("pt-BR", "chat.held.cardWaiting");

describe("a reply under a card that still waits never says it was done", () => {
  test("'Convite enviado' under an invite card nobody applied doesn't go out", async () => {
    const d = await doug("Convide diego@prova15.test", INVITE, "Convite enviado para diego@prova15.test.");
    const { run, card, reply } = await d.run();
    expect(run.status).toBe("done");
    expect(card?.meta.actionCard).toMatchObject({ kind: "workspace_action", state: "pending" });
    expect(reply).not.toContain("Convite enviado");
    expect(reply).toBe(WAITING);
  });

  test("the claim goes, the rest of the answer stays, and the line says how things stand", async () => {
    const d = await doug(
      "Convide diego@prova15.test",
      INVITE,
      "Pronto, convite enviado! O Diego entra como membro.\n\nSe quiser, depois eu apresento o time a ele.",
    );
    const { reply } = await d.run();
    expect(reply).toBe(`O Diego entra como membro.\n\nSe quiser, depois eu apresento o time a ele.\n\n${WAITING}`);
  });

  test("a reply that says the truth goes out as it was written", async () => {
    const truth = "Deixei o cartão acima para você. O convite só é enviado depois que você tocar em Aplicar.";
    const d = await doug("Convide diego@prova15.test", INVITE, truth);
    expect((await d.run()).reply).toBe(truth);
  });
});

describe("the server's line leaves once the card is decided", () => {
  /** The card applied or dismissed by the owner, then the run's replies as they stand. */
  async function decided(reply: string, decision: "apply" | "dismiss", mail: "sent" | "failed" = "sent") {
    const d = await doug("Convide diego@prova15.test", INVITE, reply);
    const first = await d.run();
    if (!first.card) throw new Error("no card");
    const heard: string[] = [];
    const off = await f.pubsub.subscribe(`channel:${first.card.channelId}`, (e) => {
      if (e.type === "message.created") heard.push((e as unknown as { messageId: string }).messageId);
    });
    await decideWorkspaceAction(
      { db: f.db, pubsub: f.pubsub, server: server(mail) },
      f.owner.id,
      f.org.id,
      first.card.id,
      decision,
      "invite_people",
    );
    const said = await f.db
      .select()
      .from(schema.messages)
      .where(and(eq(schema.messages.orgId, f.org.id), eq(schema.messages.agentRunId, first.run.id)));
    await off?.();
    const replies = said.filter((m) => !m.meta.actionCard);
    return { before: first.reply, after: replies.map((m) => m.body).join("\n"), heard, replies };
  }
  const CLAIM = "Pronto, convite enviado! O Diego entra como membro.";

  test("applied: 'Isso ainda não foi feito' leaves the reply, and the apps hear it", async () => {
    const { before, after, heard, replies } = await decided(CLAIM, "apply");
    expect(before).toContain(WAITING);
    expect(after).toBe("O Diego entra como membro.");
    expect(heard).toContain(replies[0]?.id as string);
  });

  test("dismissed, or applied with an email that failed: the line leaves too", async () => {
    expect((await decided(CLAIM, "dismiss")).after).toBe("O Diego entra como membro.");
    await f.close();
    expect((await decided(CLAIM, "apply", "failed")).after).toBe("O Diego entra como membro.");
  });

  test("a reply that was only the line points at the card instead", async () => {
    const { after } = await decided("Convite enviado para diego@prova15.test.", "apply");
    expect(after).toBe(serverText("pt-BR", "chat.held.cardDecided"));
  });

  test("a team card decided frees the line; another card of the run still waiting keeps it", async () => {
    f = await setup();
    const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev monta o time",
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("no run");
    const post = (body: string, meta: Record<string, unknown> = {}) =>
      insertMessage(f.db, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
        body,
        meta,
      });
    const card = { kind: "team_proposal", forUserId: f.owner.id, state: "pending", params: {} };
    const one = await post("card", { actionCard: card });
    const two = await post("card", { actionCard: card });
    const reply = await post(`O time está no cartão acima.\n\n${WAITING}`);
    const bodyNow = async () =>
      (await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id)))[0]?.body;
    const dismiss = (m: typeof one) =>
      writeCard({ db: f.db, pubsub: f.pubsub }, m, { ...card, state: "dismissed" } as never, "pending");
    await dismiss(one);
    expect(await bodyNow()).toContain(WAITING);
    await dismiss(two);
    expect(await bodyNow()).toBe("O time está no cartão acima.");
  });
});

describe("an email that failed before is said again under the card that resends it", () => {
  const EMAIL = "diego@prova15.test";
  /** An invitation whose email the mail server refused, then a later run of @dev with a card that sends it again. */
  async function later() {
    const d = await doug("Convide diego@prova15.test", INVITE, "ok");
    const first = await d.run();
    if (!first.card) throw new Error("no card");
    await decideWorkspaceAction(
      { db: f.db, pubsub: f.pubsub, server: server("failed") },
      f.owner.id,
      f.org.id,
      first.card.id,
      "apply",
      "invite_people",
    );
    const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev o e-mail do convite chegou pro Diego?",
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("no run");
    const card = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "card",
      meta: {
        actionCard: {
          kind: "workspace_action",
          forUserId: f.owner.id,
          state: "pending",
          params: { action: "resend_invitation", input: { email: EMAIL }, words: { email: EMAIL } },
        },
      },
    });
    return { run, card, trigger };
  }
  const FAILED = serverText("pt-BR", "chat.held.emailFailed", { email: EMAIL });

  test("neither the 'sent' nor 'the e-mail system delivers by itself' goes out, and the failure is said", async () => {
    const { run } = await later();
    const said = await holdUnmadeClaims(
      f.db,
      f.org.id,
      run.id,
      `O convite para o Diego foi gerado e enviado para \`${EMAIL}\`. Como o sistema de e-mails faz a entrega automaticamente, deixei também um cartão de reenvio caso precise reenviar.`,
    );
    expect(said).toBe(`${WAITING}\n\n${FAILED}`);
  });

  test("a reply with no claim still gets the failure said, once; one that says it is left alone", async () => {
    const { run } = await later();
    const quiet = "Deixei um cartão de reenvio acima.";
    const held = await holdUnmadeClaims(f.db, f.org.id, run.id, quiet);
    expect(held).toBe(`${quiet}\n\n${FAILED}`);
    expect(await holdUnmadeClaims(f.db, f.org.id, run.id, held)).toBe(held);
    const told = "O e-mail não saiu. Deixei um cartão de reenvio acima.";
    expect(await holdUnmadeClaims(f.db, f.org.id, run.id, told)).toBe(told);
  });

  test("once the card sends it again and the server takes it, the old failure leaves with the line", async () => {
    const { run, card } = await later();
    const reply = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: `Deixei o cartão acima.\n\n${WAITING}\n\n${FAILED}`,
      meta: {},
    });
    await decideWorkspaceAction(
      { db: f.db, pubsub: f.pubsub, server: server("sent") },
      f.owner.id,
      f.org.id,
      card.id,
      "apply",
      "resend_invitation",
    );
    const [now] = await f.db.select().from(schema.messages).where(eq(schema.messages.id, reply.id));
    expect(now?.body).toBe("Deixei o cartão acima.");
  });

  test("the tool that leaves the resend card tells the agent the last one didn't go", async () => {
    const { run, trigger } = await later();
    const action = workspaceAction("resend_invitation");
    if (!action) throw new Error("no action");
    const out = await offerWorkspaceAction(
      { pubsub: f.pubsub, server: server("failed"), cardsLeft: async () => null, hopOf: async () => 1 },
      {
        db: f.db,
        orgId: f.org.id,
        runId: run.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: null,
        triggerMessageId: trigger.id,
      } as never,
      f.owner.id,
      action,
      { input: { email: EMAIL }, words: { email: EMAIL } },
      "Reenviar",
    );
    expect(out.content).toContain(`The last email to ${EMAIL} did NOT go`);
  });
});

describe("an email the mail server didn't take is never 'sent'", () => {
  const RESEND = { action: "resend_invitation", input: { email: "helena@example.com" } };
  const invited = () => createInvitation(f.db, f.owner.id, f.org.id, { email: "helena@example.com" });

  test("resent at once and refused: the claim goes and the server says it didn't go", async () => {
    const d = await doug(
      "reenvia o convite da Helena",
      RESEND,
      "Reenviei o convite para helena@example.com.",
      "failed",
    );
    const { reply } = await d.run(invited);
    expect(reply).not.toContain("Reenviei");
    expect(reply).toBe(serverText("pt-BR", "chat.held.emailFailed", { email: "helena@example.com" }));
  });

  test("resent and taken: 'reenviei' is true and stays", async () => {
    const d = await doug("reenvia o convite da Helena", RESEND, "Reenviei o convite para helena@example.com.");
    expect((await d.run(invited)).reply).toBe("Reenviei o convite para helena@example.com.");
  });

  test("a card applied whose email failed counts too; one applied and sent is no longer held", async () => {
    const d = await doug("Convide diego@prova15.test", INVITE, "ok");
    const { run, card } = await d.run();
    if (!card) throw new Error("no card");
    expect((await unmadeOf(f.db, f.org.id, run.id)).waiting.has("invite")).toBe(true);
    await decideWorkspaceAction(
      { db: f.db, pubsub: f.pubsub, server: server("failed") },
      f.owner.id,
      f.org.id,
      card.id,
      "apply",
      "invite_people",
    );
    const after = await unmadeOf(f.db, f.org.id, run.id);
    expect(after.waiting.size).toBe(0);
    expect(after.failed).toEqual(["diego@prova15.test"]);
  });
});

describe("only a pending action card holds a reply", () => {
  /** A run of @dev with the card `actionCard` posted in it, and what its reply `words` goes out as. */
  async function under(actionCard: Record<string, unknown>, words: string) {
    f = await setup();
    const trigger = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev lista as issues",
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, trigger.id));
    if (!run) throw new Error("no run");
    await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "agent", agentId: f.agent.id, runId: run.id, hop: 1 },
      body: "card",
      meta: { actionCard },
    });
    return holdUnmadeClaims(f.db, f.org.id, run.id, words);
  }
  const connect = (state: string) => ({
    kind: "connect_app",
    forUserId: null,
    params: { connector: "github", why: "issues", request: { state } },
  });
  const CLAIM = "GitHub conectado: segue a lista.";

  test("a Connect request that expired or was connected holds nothing; one still waiting does", async () => {
    const expired = "Nobody connected GitHub: ask me again once it is.";
    expect(await under(connect("expired"), expired)).toBe(expired);
    await f.close();
    expect(await under(connect("connected"), CLAIM)).toBe(CLAIM);
    await f.close();
    expect(await under(connect("waiting"), CLAIM)).not.toContain(CLAIM);
  });

  test("a card that only opens a screen holds nothing", async () => {
    const words = "Mudei o nome do canal.";
    const open = { kind: "open_page", forUserId: null, params: { page: "members", why: "ver" } };
    expect(await under(open, words)).toBe(words);
  });

  test("under a pending card, saying nobody did it is true and stays", async () => {
    for (const truth of [
      "Nobody connected GitHub yet.",
      "Ninguém deixou o GitHub conectado.",
      "Nadie ha conectado GitHub: usa la tarjeta.",
      "Niemand hat GitHub verbunden.",
    ])
      expect(heldToTruth(truth, { waiting: new Set(["connect"]), applies: false, failed: [], unsent: [] }, "en")).toBe(
        truth,
      );
  });
});

describe("the words", () => {
  const card: Unmade = { waiting: new Set(["send", "invite", "add"]), applies: true, failed: [], unsent: [] };
  const mail: Unmade = { waiting: new Set(), applies: false, failed: ["helena@x.com"], unsent: [] };

  test("claims in the app's languages are held", () => {
    for (const claim of [
      "I invited Diego.",
      "Done!",
      "Feito ✅",
      "The invitation has been sent to Diego.",
      "Invitación enviada a Diego.",
      "J’ai envoyé l’invitation à Diego.",
      "Invito inviato a Diego.",
      "Die Einladung wurde an Diego gesendet.",
      "Uitnodiging verzonden naar Diego.",
      "Zaproszenie zostało wysłane do Diego.",
      "Приглашение отправлено Диего.",
      "Davet gönderildi.",
      "Undangan sudah dikirim ke Diego.",
      "Diegoに招待を送りました。",
      "디에고에게 초대를 보냈습니다.",
      "已发送邀请给 Diego。",
    ])
      expect(heldToTruth(claim, card, "en")).not.toContain(claim);
  });

  test("what isn't a claim stays", () => {
    for (const truth of [
      "Ainda não enviei o convite: toque em Aplicar no cartão acima.",
      "I sent you a card above: tap Apply to send the invite.",
      "Once you tap Apply, the invitation is sent.",
      "O convite será enviado quando você aplicar o cartão.",
      "Quer que eu convide mais alguém pelo cartão?",
      "La invitación no se ha enviado: pulsa Aplicar en la tarjeta.",
      "Die Einladung wird verschickt, sobald du auf der Karte auf Anwenden tippst.",
      // The test of 5 December 2026: said of a card still waiting, and true.
      "Os convites para igor@x.com e julia@x.com estão prontos no cartão logo acima, aguardando a sua confirmação para serem enviados.",
      "As invitações estão no cartão acima, para que forem enviadas por você.",
      "Las invitaciones están en la tarjeta de arriba, para que sean enviadas.",
      "Les invitations attendent sur la carte pour qu’elles soient envoyées.",
      "Gli inviti sono sulla scheda perché siano inviati da te.",
      "De uitnodigingen staan op de kaart om verzonden te worden.",
    ])
      expect(heldToTruth(truth, card, "pt-BR")).toBe(truth);
  });

  test("a reply under an applying card that never points at it gets the line", () => {
    expect(heldToTruth("Preparei o convite do Diego.", card, "pt-BR")).toBe(
      `Preparei o convite do Diego.\n\n${WAITING}`,
    );
  });

  test("only the address that failed is held", () => {
    const sent = "Reenviei o convite para ana@x.com.";
    expect(heldToTruth(sent, mail, "pt-BR")).toBe(sent);
    expect(heldToTruth("Convite reenviado para helena@x.com.", mail, "pt-BR")).not.toContain("reenviado");
    const other = "O relatório está pronto.";
    expect(heldToTruth(other, mail, "pt-BR")).toBe(other);
  });

  test("code is left as written", () => {
    const body = "```\nsent: true\n```\nO cartão acima espera você aplicar.";
    expect(heldToTruth(body, card, "pt-BR")).toBe(body);
  });

  test("holding twice changes nothing, in every language", () => {
    const all: Unmade = {
      waiting: new Set(["send", "invite", "add", "remove", "change", "create"]),
      applies: true,
      failed: ["helena@x.com"],
      unsent: ["ana@x.com"],
    };
    for (const locale of LOCALE_CODES) {
      const once = heldToTruth("Convite enviado para helena@x.com. Convite enviado para ana@x.com.", all, locale);
      expect(heldToTruth(once, all, locale)).toBe(once);
      for (const key of ["cardWaiting", "emailFailed", "emailNone"]) {
        const line = serverText(locale, `chat.held.${key}`, { email: "helena@x.com, ana@x.com" });
        expect(heldToTruth(line, all, locale)).toContain(line);
      }
    }
  });
});
