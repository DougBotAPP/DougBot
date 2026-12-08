import { describe, expect, test } from "bun:test";
import { whatsappShown, whatsappWaiting } from "../src/lib/whatsapp-shown";
import type { WhatsAppAccount } from "../src/whatsapp/types";

const account = (counts: Partial<Pick<WhatsAppAccount, "unreadCount" | "needsPersonCount">>) =>
  ({ id: "a", ...counts }) as WhatsAppAccount;

describe("whatsappShown (one rule for the rail, the full sidebar, Ferramentas and the phone)", () => {
  test("needs the server's gateway", () => {
    expect(whatsappShown(undefined)).toBe(false);
    expect(whatsappShown({ on: false, manage: true, accounts: [account({})] })).toBe(false);
  });

  test("shows to who has a number or may connect the first one", () => {
    expect(whatsappShown({ on: true, manage: true, accounts: [] })).toBe(true);
    expect(whatsappShown({ on: true, manage: false, accounts: [account({})] })).toBe(true);
    expect(whatsappShown({ on: true, manage: false, accounts: [] })).toBe(false);
  });
});

describe("whatsappWaiting", () => {
  test("adds unread messages and conversations handed to a person, on every number", () => {
    const accounts = [account({ unreadCount: 2, needsPersonCount: 1 }), account({ unreadCount: 4 }), account({})];
    expect(whatsappWaiting({ on: true, manage: false, accounts })).toBe(7);
  });

  test("is nothing where WhatsApp doesn't show", () => {
    expect(whatsappWaiting({ on: false, manage: false, accounts: [account({ unreadCount: 3 })] })).toBe(0);
    expect(whatsappWaiting(null)).toBe(0);
  });
});
