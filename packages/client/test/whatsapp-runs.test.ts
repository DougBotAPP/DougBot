import { describe, expect, test } from "bun:test";
import { type WhatsAppSenderFacts, whatsappSender } from "../src/lib/whatsapp-runs";

const from = (over: Partial<WhatsAppSenderFacts> = {}): WhatsAppSenderFacts => ({
  fromMe: false,
  senderName: "Ana",
  senderPhone: "5511999990000",
  autoRule: null,
  sentByUserId: null,
  sentByAgentId: null,
  ...over,
});
const ours = (over: Partial<WhatsAppSenderFacts> = {}) => from({ fromMe: true, senderName: "Loja", ...over });

describe("whatsappSender (one rule for a run of bubbles, on the web and the phone)", () => {
  test("a conversation with one person is all theirs, under whichever address a message came", () => {
    const byNumber = from();
    const byHiddenNumber = from({ senderPhone: null });
    const renamed = from({ senderName: "Ana Ribeiro" });
    expect(whatsappSender(byNumber, false)).toBe(whatsappSender(byHiddenNumber, false));
    expect(whatsappSender(byNumber, false)).toBe(whatsappSender(renamed, false));
  });

  test("in a group each member is a sender, by number and name", () => {
    const ana = from();
    const bruno = from({ senderName: "Bruno", senderPhone: "5511900000001" });
    expect(whatsappSender(ana, true)).toBe(whatsappSender(from(), true));
    expect(whatsappSender(ana, true)).not.toBe(whatsappSender(bruno, true));
  });

  test("two members whose numbers WhatsApp hides are told apart by their names", () => {
    const carla = from({ senderName: "Carla", senderPhone: null });
    const davi = from({ senderName: "Davi", senderPhone: null });
    expect(whatsappSender(carla, true)).not.toBe(whatsappSender(davi, true));
    expect(whatsappSender(carla, true)).toBe(whatsappSender({ ...carla }, true));
  });

  test("ours is whose it is: a rule's, an agent's, a person's in the app, the phone's", () => {
    const senders = [
      ours({ autoRule: "away" }),
      ours({ sentByAgentId: "agent-1" }),
      ours({ sentByAgentId: "agent-2" }),
      ours({ sentByUserId: "user-1" }),
      ours({ sentByUserId: "user-2" }),
      ours(),
    ].map((m) => whatsappSender(m, false));
    expect(new Set(senders).size).toBe(senders.length);
    // Every automatic reply is the rule's, whichever rule sent it.
    expect(whatsappSender(ours({ autoRule: "welcome" }), false)).toBe(
      whatsappSender(ours({ autoRule: "away" }), false),
    );
    // Ours never reads as theirs, in a group either, whatever name the number carries.
    expect(whatsappSender(ours(), true)).toBe(whatsappSender(ours(), false));
    expect(whatsappSender(ours({ senderName: "Ana" }), true)).not.toBe(whatsappSender(from(), true));
  });
});
