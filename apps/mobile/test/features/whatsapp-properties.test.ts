import { expect, test } from "bun:test";
import type { WhatsAppChat, WhatsAppMessage } from "@dougbot/client";
import { quoteOf, quoteText } from "../../src/features/whatsapp/media-rules";
import { chatCounts, filterChats, previewOf, runPlace } from "../../src/features/whatsapp/rules";
import { whatsappWords } from "../../src/features/whatsapp/words";

test("outside message kinds always yield words in lists and quotes", () => {
  for (const lang of ["en", "pt-BR", "PT", "fr", undefined]) {
    const w = whatsappWords(lang);
    for (const kind of [
      ...Object.keys(w.kind),
      ...Object.getOwnPropertyNames(Object.prototype),
      "text",
      "unknown",
      "",
    ]) {
      const name = Object.entries(w.kind).find(([key]) => key === kind)?.[1] ?? w.kind.other;
      for (const body of ["", " ", "hello"]) {
        expect(quoteText({ kind, body }, w)).toBe(body || name);
        expect(previewOf(kind, body, w)).toBe(body || (kind === "text" ? "" : name));
      }
    }
  }
});

// 5ea78e3013, d675b0190b. On an inverted timeline the oldest item in each sender's run gets the name, even on a sticker.
test("every group run starts and ends once across all sticker and sender sequences", () => {
  for (let mask = 0; mask < 1024; mask++) {
    const messages = Array.from(
      { length: 5 },
      (_, i) =>
        ({
          senderName: mask & (1 << i) ? "João" : "Ana",
          senderPhone: null,
          fromMe: false,
          at: "2026-01-02T13:00:00Z",
          kind: mask & (32 << i) ? "sticker" : "text",
          sentByUserId: null,
          sentByAgentId: null,
        }) as WhatsAppMessage,
    );
    for (const [i, m] of messages.entries()) {
      const place = runPlace(messages, i, { group: true, me: null, complete: !!(mask & 1) });
      expect(place.first).toBe(m.senderName !== messages[i + 1]?.senderName);
      expect(place.last).toBe(m.senderName !== messages[i - 1]?.senderName);
      const quote = quoteOf({ ...m, body: "x".repeat(mask) });
      expect(quote.senderName).toBe(m.senderName);
      expect(quote.body).toBe("x".repeat(Math.min(mask, 300)));
    }
  }
});

test("mobile search preserves order and matches every word across fields", () => {
  const chats = Array.from(
    { length: 64 },
    (_, i) =>
      ({
        id: String(i),
        name: i & 1 ? "João" : "Íris",
        phone: i & 2 ? "123" : "456",
        lastText: i & 4 ? "açaí" : "pão",
        group: !!(i & 8),
        unread: i & 16 ? 3 : 0,
        ignored: !!(i & 32),
      }) as WhatsAppChat,
  );
  for (const filter of ["all", "ignored", "groups", "unread"] as const) {
    for (let mask = 0; mask < 8; mask++) {
      const query = ["JOAO", "23", "acai"]
        .filter((_, i) => mask & (1 << i))
        .reverse()
        .join("   ");
      const expected = chats.filter(
        (c, i) =>
          (filter === "ignored") === c.ignored &&
          (filter !== "groups" || c.group) &&
          (filter !== "unread" || c.unread > 0) &&
          (i & mask) === mask,
      );
      expect(filterChats(chats, filter, query, whatsappWords("pt"))).toEqual(expected);
    }
  }
});

// 345087c48f. Old servers can omit needsPerson. Ignored rows must never contribute to an active badge.
test("every inbox badge agrees with its filter even when ignored chats have activity", () => {
  const chats = Array.from(
    { length: 96 },
    (_, i) =>
      ({
        id: String(i),
        ignored: !!(i & 1),
        unread: i & 2 ? 20 : 0,
        agent: i & 4 ? "person" : "on",
        suggestion: i & 8 ? { id: String(i) } : null,
        needsPerson: [true, false, undefined][i % 3],
      }) as WhatsAppChat,
  );
  for (let n = 0; n <= chats.length; n++) {
    const list = chats.slice(0, n);
    const counts = chatCounts(list);
    for (const key of ["needs_person", "suggestions", "unread"] as const) {
      const visible = filterChats(list, key, "", whatsappWords("en"));
      expect(visible.every((c) => !c.ignored)).toBe(true);
      expect(counts[key]).toBe(visible.length);
    }
    expect(counts.needs_person).toBe(list.filter((c) => !c.ignored && (c.needsPerson ?? c.agent === "person")).length);
  }
});
