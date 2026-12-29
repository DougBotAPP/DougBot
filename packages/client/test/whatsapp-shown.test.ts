import { expect, test } from "bun:test";
import { exhaust, product } from "@dougbot/ui/testing/property";
import { whatsappMine, whatsappQr, whatsappShown, whatsappUnread, whatsappWaiting } from "../src/lib/whatsapp-shown";
import type { WhatsAppAccount } from "../src/whatsapp/types";

test("without an overview every WhatsApp entry point stays quiet", () => {
  for (const empty of [null, undefined]) {
    expect(whatsappShown(empty)).toBe(false);
    expect(whatsappQr(empty)).toBe(false);
    expect(whatsappMine(empty)).toEqual([]);
    expect(whatsappUnread(empty)).toBe(0);
    expect(whatsappWaiting(empty)).toBe(0);
  }
});

// 4d36b6fdd8, 325f2ae0ce. The rail, full sidebar and phone share a rule.
// Only pairing depends on the gateway. Older servers omit the QR flag.
test("every account subset has the same visibility and counts with or without a gateway", () => {
  const numbers = [
    { id: "mine", mine: true, unreadCount: 2, needsPersonCount: 1 },
    { id: "managed", mine: false, manage: true, unreadCount: 4 },
    { id: "shared", mine: true, shared: true },
  ] as WhatsAppAccount[];
  const both = [true, false];
  const subsets = Array.from({ length: 1 << numbers.length }, (_, mask) => mask);
  exhaust(product(both, both, [...both, undefined], subsets), ([on, manage, qr, mask]) => {
    const accounts = numbers.filter((_, i) => mask & (1 << i));
    const overview = { on, manage, accounts, ...(qr === undefined ? {} : { qr }) };
    const unread = on ? (mask & 1 ? 2 : 0) + (mask & 2 ? 4 : 0) : 0;
    expect(whatsappShown(overview)).toBe(on && (manage || mask !== 0));
    expect(whatsappQr(overview)).toBe(on && qr !== false);
    expect(whatsappMine(overview).map((a) => a.id)).toEqual(on && mask & 1 ? ["mine"] : []);
    expect(whatsappUnread(overview)).toBe(unread);
    expect(whatsappWaiting(overview)).toBe(unread + (on && mask & 1 ? 1 : 0));
  });
});
