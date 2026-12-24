import { describe, expect, test } from "bun:test";
import { whatsappMine, whatsappQr, whatsappShown, whatsappUnread, whatsappWaiting } from "../src/lib/whatsapp-shown";
import type { WhatsAppAccount } from "../src/whatsapp/types";

const account = (counts: Partial<Pick<WhatsAppAccount, "unreadCount" | "needsPersonCount">>) =>
  ({ id: "a", ...counts }) as WhatsAppAccount;

describe("whatsappShown (one rule for the rail, the full sidebar, Ferramentas and the phone)", () => {
  test("needs WhatsApp on (every current server: Meta's Cloud API needs no gateway)", () => {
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

  test("the tab's title and the app's icon count the unread messages alone", () => {
    const accounts = [account({ unreadCount: 2, needsPersonCount: 1 }), account({ unreadCount: 4 }), account({})];
    expect(whatsappUnread({ on: true, manage: false, accounts })).toBe(6);
    expect(whatsappUnread({ on: false, manage: false, accounts })).toBe(0);
    expect(whatsappUnread(undefined)).toBe(0);
  });

  test("is nothing where WhatsApp doesn't show", () => {
    expect(whatsappWaiting({ on: false, manage: false, accounts: [account({ unreadCount: 3 })] })).toBe(0);
    expect(whatsappWaiting(null)).toBe(0);
  });
});

test("whatsappMine: the numbers the person answers, never one shared from another workspace", () => {
  const accounts = [
    { id: "mine", mine: true },
    { id: "managed", mine: false, manage: true },
    { id: "shared", mine: true, shared: true },
  ] as WhatsAppAccount[];
  expect(whatsappMine({ on: true, manage: true, accounts }).map((a) => a.id)).toEqual(["mine"]);
  expect(whatsappMine({ on: false, manage: true, accounts })).toEqual([]);
  expect(whatsappMine(undefined)).toEqual([]);
});

describe("whatsappQr (a number by QR code needs the server's gateway)", () => {
  test("false where the server says so: only Meta's Cloud API, as on an install with no Docker", () => {
    expect(whatsappQr({ on: true, qr: false, manage: true, accounts: [] })).toBe(false);
    expect(whatsappQr({ on: true, qr: true, manage: true, accounts: [] })).toBe(true);
  });
  test("an older server that doesn't say had the gateway whenever WhatsApp was on", () => {
    expect(whatsappQr({ on: true, manage: true, accounts: [] })).toBe(true);
    expect(whatsappQr({ on: false, manage: true, accounts: [] })).toBe(false);
    expect(whatsappQr(undefined)).toBe(false);
  });
});
