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
import { heldToTruth, type Unmade, unmadeOf } from "../src/unmade-claims";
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
