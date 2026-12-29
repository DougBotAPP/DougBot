import { expect, test } from "bun:test";
import { serverText } from "@dougbot/i18n";
import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { heldToTruth, type Unmade } from "../src/unmade-claims";

const pending: Unmade = { waiting: new Set(["send", "invite", "add"]), applies: true, failed: [], unsent: [] };

test("558c5a7f10: future invitations stay conditional across punctuation and display languages", () => {
  for (const sentence of [
    "Os convites estão no cartão acima, aguardando a sua confirmação para serem enviados",
    "Las invitaciones están en la tarjeta de arriba, para que sean enviadas",
    "Les invitations attendent sur la carte pour qu’elles soient envoyées",
    "Gli inviti sono sulla scheda perché siano inviati da te",
    "De uitnodigingen staan op de kaart om verzonden te worden",
  ])
    for (const punct of [".", "!", ""])
      for (const locale of LOCALE_CODES) {
        const truth = sentence + punct;
        expect(heldToTruth(truth, pending, locale)).toBe(truth);
      }
});

test("17147e1c37: a failed invitation cannot claim automatic delivery, and the notice appears once", () => {
  for (const email of ["a@example.com", "reader+1@example.org"]) {
    const mail: Unmade = { ...pending, failed: [email], lost: [email] };
    for (const locale of LOCALE_CODES) {
      const line = serverText(locale, "chat.held.emailFailed", { email });
      for (const sentence of [
        "O sistema de e-mails faz a entrega automaticamente.",
        "Deixei um cartão de reenvio acima.",
        `Convite enviado para ${email}.`,
      ]) {
        const once = heldToTruth(sentence, mail, locale);
        expect(once.split(line)).toHaveLength(2);
        if (!sentence.includes("cartão")) expect(once).not.toContain(sentence);
        expect(heldToTruth(once, mail, locale)).toBe(once);
      }
    }
  }
});
