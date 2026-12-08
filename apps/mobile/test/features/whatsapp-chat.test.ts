import { describe, expect, test } from "bun:test";
import type { WhatsAppMessage } from "@dougbot/client";
import {
  holdAt,
  linkParts,
  type RunContext,
  runPlace,
  runSender,
  waveBars,
  withoutLast,
  writerOf,
} from "../../src/features/whatsapp/rules";

describe("links in a message", () => {
  test("addresses, www and e-mails become links, sentence punctuation stays outside", () => {
    expect(linkParts("olha https://dougbot.app/a?b=1, e www.zim.com.br.")).toEqual([
      { text: "olha " },
      { text: "https://dougbot.app/a?b=1", href: "https://dougbot.app/a?b=1" },
      { text: ", e " },
      { text: "www.zim.com.br", href: "https://www.zim.com.br" },
      { text: "." },
    ]);
    expect(linkParts("escreve pra ana@farol.example")).toEqual([
      { text: "escreve pra " },
      { text: "ana@farol.example", href: "mailto:ana@farol.example" },
    ]);
    expect(linkParts("(https://en.wikipedia.org/wiki/Foo_(bar))")).toEqual([
      { text: "(" },
      { text: "https://en.wikipedia.org/wiki/Foo_(bar)", href: "https://en.wikipedia.org/wiki/Foo_(bar)" },
      { text: ")" },
    ]);
    expect(linkParts("sem link aqui")).toEqual([{ text: "sem link aqui" }]);
    expect(linkParts("")).toEqual([{ text: "" }]);
  });
});

describe("a voice message's bars", () => {
  test("WhatsApp's loudness is taken to the bars drawn, the loudest at full height", () => {
    const bars = waveBars([0, 50, 100, 25], "x", 2);
    expect(bars).toEqual([0.5, 1]);
    expect(waveBars([0, 0], "x", 3).every((b) => b >= 0.12)).toBe(true);
  });
  test("without one, each message keeps a shape of its own", () => {
    expect(waveBars(null, "a", 10)).toEqual(waveBars(undefined, "a", 10));
    expect(waveBars(null, "a", 10)).not.toEqual(waveBars(null, "b", 10));
  });
});

describe("holding the mic", () => {
  test("left far enough drops the take, up far enough locks it", () => {
    expect(holdAt(0, 0)).toBe("hold");
    expect(holdAt(-60, -20)).toBe("hold");
    expect(holdAt(-120, -10)).toBe("cancel");
    expect(holdAt(-10, -90)).toBe("lock");
  });
});

describe("erasing from the emoji panel", () => {
  test("an emoji goes as one, whatever it is made of", () => {
    expect(withoutLast("oi 👍🏽")).toBe("oi ");
    expect(withoutLast("👨‍👩‍👧")).toBe("");
    expect(withoutLast("🇧🇷🇧🇷")).toBe("🇧🇷");
    expect(withoutLast("abc")).toBe("ab");
    expect(withoutLast("")).toBe("");
  });
});

/** Who a bubble is from is said once per run (the web's rule: `packages/client/src/lib/whatsapp-runs.ts`). */
describe("a run of one sender's bubbles", () => {
  const ME = "user-me";
  const NOON = new Date(2026, 10, 20, 12, 0, 0).getTime();
  const at = (minutes: number) => new Date(NOON + minutes * 60_000).toISOString();
  let n = 0;
  const message = (over: Partial<WhatsAppMessage> = {}): WhatsAppMessage => {
    n += 1;
    return {
      id: `run-${n}`,
      chatId: "c",
      fromMe: false,
      senderName: "Ana",
      senderPhone: "5511999990000",
      kind: "text",
      body: "oi",
      replyToId: null,
      media: null,
      file: false,
      status: "received",
      sentByUserId: null,
      sentByAgentId: null,
      at: at(n),
      ...over,
    };
  };
  const ours = (over: Partial<WhatsAppMessage> = {}) => message({ fromMe: true, senderName: "Loja", ...over });
  const sticker = (over: Partial<WhatsAppMessage> = {}) =>
    message({
      kind: "sticker",
      body: "",
      file: true,
      media: { mimeType: "image/webp", fileName: null, seconds: null },
      ...over,
    });
  const bruno = { senderName: "Bruno", senderPhone: "5511900000001" };
  /** Each message's place in its run, for a conversation written oldest first (the list holds it latest first). */
  const places = (oldestFirst: WhatsAppMessage[], run: Partial<RunContext> = {}) => {
    const latestFirst = [...oldestFirst].reverse();
    return oldestFirst.map((m) =>
      runPlace(latestFirst, latestFirst.indexOf(m), { group: false, me: ME, complete: true, ...run }),
    );
  };
  const flags = (all: { first: boolean; last: boolean; says: boolean }[], flag: "first" | "last" | "says") =>
    all.map((place) => place[flag]);

  test("ours carries a name only when someone else wrote it: the agent, or a colleague", () => {
    expect(writerOf(ours({ sentByAgentId: "ada" }), ME)).toEqual({ type: "agent", id: "ada" });
    expect(writerOf(ours({ sentByUserId: "bia" }), ME)).toEqual({ type: "person", id: "bia" });
    expect(writerOf(ours({ sentByUserId: ME }), ME)).toBeNull();
    expect(writerOf(ours(), ME)).toBeNull();
    expect(writerOf(ours({ autoRule: "away" }), ME)).toBeNull();
    // Theirs is never ours to sign.
    expect(writerOf(message(), ME)).toBeNull();
  });

  test("what carries no name is one sender, so a run never parts with nothing to say why", () => {
    const unnamed = [ours({ sentByUserId: ME }), ours(), ours({ autoRule: "away" })].map((m) =>
      runSender(m, false, ME),
    );
    expect(new Set(unnamed).size).toBe(1);
    const named = [ours({ sentByAgentId: "ada" }), ours({ sentByAgentId: "bob" }), ours({ sentByUserId: "bia" })].map(
      (m) => runSender(m, false, ME),
    );
    expect(new Set([...named, ...unnamed]).size).toBe(4);
    // Ours never reads as theirs.
    expect(runSender(ours({ senderName: "Ana" }), true, ME)).not.toBe(runSender(message(), true, ME));
  });

  test("who wrote ours is said once, by the run's first bubble, and again when the writer changes", () => {
    const all = places([
      ours({ sentByAgentId: "ada" }),
      ours({ sentByAgentId: "ada" }),
      ours({ sentByUserId: ME }),
      ours(),
      ours({ autoRule: "away" }),
      ours({ sentByUserId: "bia" }),
      ours({ sentByAgentId: "ada" }),
      ours({ sentByAgentId: "ada" }),
    ]);
    expect(flags(all, "says")).toEqual([true, false, true, false, false, true, true, false]);
    // The room over a run and the cut corner under it follow the same runs.
    expect(flags(all, "first")).toEqual([true, false, true, false, false, true, true, false]);
    expect(flags(all, "last")).toEqual([false, true, false, false, true, true, false, true]);
  });

  test("a group's sender is said once per run; a conversation with one person is one sender's", () => {
    const talk = () => [message(), message(), message(bruno), message(bruno), message()];
    expect(flags(places(talk(), { group: true }), "says")).toEqual([true, false, true, false, true]);
    expect(flags(places(talk(), { group: true }), "last")).toEqual([false, true, false, true, true]);
    expect(flags(places(talk()), "says")).toEqual([true, false, false, false, false]);
  });

  test("two members whose numbers WhatsApp hides are two senders, by their names", () => {
    const carla = { senderName: "Carla", senderPhone: null };
    const davi = { senderName: "Davi", senderPhone: null };
    const all = places([message(carla), message(davi), message(davi), message(carla)], { group: true });
    expect(flags(all, "says")).toEqual([true, true, false, true]);
  });

  test("a run that begins with stickers is named by its first bubble: a sticker has none to write in", () => {
    const opens = places([sticker(bruno), sticker(bruno), message(bruno), message(bruno)], { group: true });
    expect(flags(opens, "says")).toEqual([false, false, true, false]);
    expect(flags(opens, "first")).toEqual([true, false, false, false]);
    // The agent's sticker, then its words: the words are signed.
    const agent = { fromMe: true, senderName: "Loja", sentByAgentId: "ada" };
    expect(flags(places([message(), sticker(agent), message(agent), message(agent)]), "says")).toEqual([
      true,
      false,
      true,
      false,
    ]);
    // A sticker after the bubble that said it changes nothing.
    expect(flags(places([message(bruno), sticker(bruno), message(bruno)], { group: true }), "says")).toEqual([
      true,
      false,
      false,
    ]);
    // A sticker whose file was not kept is a row that names it, a bubble like any other.
    const lost = message({ ...bruno, kind: "sticker", body: "", file: false, media: null });
    expect(flags(places([lost, message(bruno)], { group: true }), "says")).toEqual([true, false]);
  });

  test("another day starts a run again, and so does the oldest message loaded", () => {
    const nextDay = message({ at: new Date(NOON + 86_400_000).toISOString() });
    const all = places([message({ at: at(0) }), message({ at: at(1) }), nextDay]);
    expect(flags(all, "says")).toEqual([true, false, true]);
    expect(flags(all, "last")).toEqual([false, true, true]);
    // More pages may come: the oldest one here still opens what is on the screen.
    expect(flags(places([message(), message()], { complete: false }), "first")).toEqual([true, false]);
    expect(runPlace([], 0, { group: false, me: ME, complete: true })).toEqual({
      first: false,
      last: false,
      says: false,
    });
  });
});
