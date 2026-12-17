import { describe, expect, test } from "bun:test";
import { draftLinks, isOwnFileLink, linkTrouble } from "../src/lib/link-check";
import { findPromise, promisePhrase, rewritePromise } from "../src/lib/promise-check";

// Wednesday 2026-12-16, 10:00 on the device's clock.
const now = new Date(2026, 11, 16, 10, 0);

describe("antes de você prometer: the deadline in a draft", () => {
  test("a promise with a weekday, in Portuguese", () => {
    const text = "Oi! Entrego a proposta até sexta, combinado?";
    const p = findPromise(text, now);
    expect(p).toMatchObject({ day: "2026-12-18", lang: "pt", prep: "até", shape: "day" });
    expect(text.slice(p?.start, p?.end)).toBe("até sexta");
  });

  test("a day and an hour", () => {
    const text = "te mando amanhã às 15h";
    const p = findPromise(text, now);
    expect(p).toMatchObject({ day: "2026-12-17", time: "15:00", lang: "pt" });
    expect(text.slice(p?.start, p?.end)).toBe("amanhã às 15h");
    expect(findPromise("consigo entregar sexta-feira 9h30", now)).toMatchObject({ day: "2026-12-18", time: "09:30" });
  });

  test("an hour alone is today; one already past is no promise", () => {
    expect(findPromise("fica pronto até as 17h", now)).toMatchObject({
      day: "2026-12-16",
      time: "17:00",
      shape: "time",
    });
    expect(findPromise("fica pronto até as 9h", now)).toBeNull();
  });

  test("numbered days", () => {
    expect(findPromise("entrego dia 20", now)).toMatchObject({ day: "2026-12-20", shape: "date" });
    expect(findPromise("entrego até 05/01", now)).toMatchObject({ day: "2027-01-05", shape: "date" });
    // Day 3 already passed this month: next month's.
    expect(findPromise("mando dia 3", now)).toMatchObject({ day: "2027-01-03" });
  });

  test("in English", () => {
    const text = "I'll send it by Friday at 3pm";
    const p = findPromise(text, now);
    expect(p).toMatchObject({ day: "2026-12-18", time: "15:00", lang: "en", prep: "by" });
    expect(text.slice(p?.start, p?.end)).toBe("by Friday at 3pm");
  });

  test("a date without a promise is left alone", () => {
    expect(findPromise("a reunião é sexta às 15h", now)).toBeNull();
    expect(findPromise("the meeting is on Friday", now)).toBeNull();
    expect(findPromise("entrego logo", now)).toBeNull();
  });

  test("the alternative is said the way the deadline was", () => {
    const text = "Entrego até sexta, ok?";
    const p = findPromise(text, now);
    if (!p) throw new Error("no promise");
    expect(rewritePromise(text, p, { day: "2026-12-21" }, now)).toBe("Entrego até segunda, ok?");
    expect(rewritePromise(text, p, { day: "2026-12-17" }, now)).toBe("Entrego até amanhã, ok?");
    const timed = findPromise("Te mando amanhã às 15h", now);
    if (!timed) throw new Error("no promise");
    expect(promisePhrase(timed, { day: "2026-12-17", time: "16:00" }, now)).toBe("amanhã às 16h");
    const hour = findPromise("fica pronto até as 15h", now);
    if (!hour) throw new Error("no promise");
    expect(promisePhrase(hour, { day: "2026-12-16", time: "16:30" }, now)).toBe("até as 16h30");
    const en = findPromise("I'll send it by Friday at 3pm", now);
    if (!en) throw new Error("no promise");
    expect(promisePhrase(en, { day: "2026-12-21", time: "15:00" }, now)).toBe("by Monday at 3pm");
    expect(promisePhrase(en, { day: "2026-12-28" }, now)).toBe("by the 28th");
  });

  test("a deadline at the start of the sentence keeps its capital", () => {
    const text = "Amanhã te entrego.";
    const p = findPromise(text, now);
    if (!p) throw new Error("no promise");
    expect(rewritePromise(text, p, { day: "2026-12-18" }, now)).toBe("Sexta te entrego.");
  });
});

describe("na pele do cliente: a draft's links", () => {
  test("found once each, own files told apart, trouble worst first", () => {
    const org = "11111111-1111-4111-8111-111111111111";
    const file = "22222222-2222-4222-8222-222222222222";
    const own = `https://app.example/org/${org}/drive/${file}`;
    expect(draftLinks(`Veja ${own}. E https://docs.example/d/1, https://docs.example/d/1`)).toEqual([
      own,
      "https://docs.example/d/1",
    ]);
    expect(isOwnFileLink(own, "https://app.example")).toBe(true);
    expect(isOwnFileLink(own, "https://other.example")).toBe(false);
    expect(isOwnFileLink("https://app.example/org/x/settings", "https://app.example")).toBe(false);
    expect(
      linkTrouble([
        { url: "a", verdict: "open" },
        { url: "b", verdict: "broken" },
        { url: "c", verdict: "asks_access" },
        { url: "d", verdict: "unchecked" },
      ]).map((c) => c.url),
    ).toEqual(["c", "b"]);
  });
});
