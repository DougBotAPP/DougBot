import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { eq, schema } from "@dougbot/db";
import { appLocale, LOCALE_CODES } from "@dougbot/i18n/locale";
import { createAgent } from "../src";
import { emailArtAt, emailArtFor, emailCrew, emailsByLocale, renderEmail } from "../src/email";
import { BREAK, inertLines, inertText } from "../src/email/inert";
import { groupBy } from "../src/groups";
import { pushStrings, renderPush } from "../src/push-messages";
import { EMAIL_SAMPLES } from "./email-samples";
import { setupEach } from "./fixtures";

const setup = setupEach(afterEach);

test("email groups keep first language order, repeated addresses and legacy Portuguese keys", () => {
  const tags = [...LOCALE_CODES, "pt_PT", "in", "zh-TW", "en_GB", "unknown", null];
  for (let offset = 0; offset < tags.length; offset++) {
    const people = Array.from({ length: 200 }, (_, i) => ({
      email: `a${i % 13}@example.org`,
      locale: tags[(i + offset) % tags.length] ?? null,
    }));
    const codes = people.map((r) => appLocale([r.locale], true) ?? "en");
    expect(emailsByLocale(people, "mail")).toEqual(
      [...new Set(codes)].map((locale) => ({
        locale,
        key: locale === "pt-BR" ? "mail" : `mail:${locale}`,
        to: people.filter((_, i) => codes[i] === locale).map((r) => r.email),
      })),
    );
  }
});

test("e000cf97cd: the email pictures each selected live teammate once, then the oldest remaining teammates", async () => {
  const { db, owner, org, agent } = await setup({ rightHand: true });
  const people = [agent];
  for (const handle of ["red", "blue", "green", "yellow"]) {
    people.push(await createAgent(db, owner.id, org.id, { name: handle, handle }, { model: "claude-sonnet-5-5" }));
  }
  for (const [i, p] of people.entries())
    await db
      .update(schema.agents)
      .set({ createdAt: new Date(i), archivedAt: i === 2 ? new Date() : null })
      .where(eq(schema.agents.id, p.id));
  const all = await db.select().from(schema.agents);
  const builtin = all.find((p) => p.builtin);
  if (!builtin) throw new Error("missing built-in");
  for (let i = 0; i < people.length; i++) {
    const selected = people.slice(i).reverse();
    const ids = [builtin.id, ...selected.flatMap((p) => [p.id, p.id])];
    const expected = [...new Set([...selected, ...people])].filter((p) => p !== people[2]).slice(0, 4);
    expect((await emailCrew(db, org.id, ids)).map((p) => p.handle)).toEqual(expected.map((p) => p.handle));
  }
});

test("395ffbf4fe bd9666a7fa 4579a8430e: support keeps logs through the grapheme limit and breaks links after clipping", () => {
  for (const token of ["a", "e\u0301", "👍🏽", "🧑‍💻", "が"]) {
    for (let n = 1; n < 80; n++) {
      const word = token.repeat(n);
      expect(inertLines(`\n \r\n${word}\r\n\n`, n)).toBe(word);
      expect(inertLines(`${word}x`, n)).toBe(`${token.repeat(n - 1)}…`);
      expect(inertText(word, n).split(BREAK)).toEqual(
        Array.from({ length: Math.ceil(n / 30) }, (_, i) => token.repeat(Math.min(30, n - i * 30))),
      );
      const log = `${"a.".repeat(n)}end`;
      expect(inertLines(log, log.length)).toBe(`${`a.${BREAK}`.repeat(n)}end`);
    }
  }
  for (const n of [4, 16, 64, 256])
    expect([...inertLines(`${"👩‍".repeat(1000)}👩`, n)].length).toBeLessThanOrEqual(4 * n);
  expect(inertLines(`a\t b${"\n".repeat(5000)}123456789`)).toBe("a b\n\n123456789");
});

test("be503e808a 11c2e830b6: invitation names keep their punctuation inside the same span in every language", () => {
  const sample = EMAIL_SAMPLES["invitation.en"];
  if (sample?.kind !== "invitation") throw new Error("missing invitation");
  for (const locale of LOCALE_CODES)
    for (let n = 1; n <= 5; n++) {
      const channels = Array.from({ length: n }, (_, i) => `case-${i}`);
      const { html } = renderEmail({ ...sample, channels, locale });
      for (const name of channels)
        expect(html).toMatch(new RegExp(`<span style="display:inline-block">#${name}[,、，]*</span>(?![,、，])`));
    }
});

test("f5af0f13cb aca7c7813b d291caf645: linked email fetches only from its host, attached email fetches nothing", async () => {
  const sample = EMAIL_SAMPLES["verify_email.en"];
  if (!sample) throw new Error("missing email");
  const attached = await emailArtFor(
    "http://localhost:3000",
    resolve(import.meta.dir, "../../../apps/web/public"),
    "attach",
  );
  for (const n of [12, 35, 36, 37, 48]) {
    const host = `${"a".repeat(n - 8)}-h.testx`;
    const url = `https://${host}`;
    const art = emailArtAt(url);
    const { html } = renderEmail(sample, art);
    expect(html).toContain(`<span style="display:inline-block">${n <= 36 ? "at " : ""}${host}.</span>`);
    for (const locale of LOCALE_CODES) {
      const body = renderEmail({ ...sample, locale }, art).html;
      expect(body).toContain(`${url}/email/manrope-latin.woff2`);
      for (const [, source] of body.matchAll(/(?:src="|url\(')(https?:[^"']+)/g))
        expect(source).toStartWith(`${url}/email/`);
      expect(renderEmail({ ...sample, locale }, attached).html).not.toMatch(/(?:src="|url\('?)https?:|@font-face/);
    }
  }
});

test("141d4408e0 bc0105f750 1c636e9697: push words keep the right names and omit private notes and percentages", () => {
  for (const locale of LOCALE_CODES)
    for (const personal of [true, false]) {
      const base = { personal, waiting: true, actorName: "Adel", title: "Echo", text: "private", percent: 76 };
      const render = (kind: string, more = {}) => renderPush(locale, { ...base, kind, ...more });
      const suggestion = render("join_request", { suggestedBy: "Uma" });
      expect(suggestion.title).toContain("Uma");
      expect(suggestion.title).toContain("Echo");
      expect(suggestion.body).not.toContain("private");
      const reached = render("usage_limit", { status: "reached" });
      expect(reached.title).toContain("Adel");
      expect(reached.title).not.toContain("76");
      expect(render("usage_limit", { status: "warning" }).title).toContain("76");
      expect(render("routine_waiting_plan").body).toContain("Echo");
      for (const reason of Object.getOwnPropertyNames(Object.prototype)) {
        const push = render("widget_failed", { text: "", reason });
        expect(push.body).toBe(pushStrings(locale).widgetFailedBody);
      }
    }
});

test("grouping a stream preserves duplicates and relative order, including null and prototype names", () => {
  const keys = [null, undefined, 0, "", "constructor", "__proto__", false, 7, NaN];
  for (let n = 0; n < 200; n++) {
    const rows = Array.from({ length: n }, (_, i) => ({ key: keys[(i * 17 + n) % keys.length], i }));
    const groups = groupBy(rows.values(), (r) => r.key);
    expect([...groups.keys()]).toEqual([...new Set(rows.map((r) => r.key).filter((k) => k !== undefined))]);
    for (const [key, items] of groups) expect(items).toEqual(rows.filter((r) => Object.is(r.key, key)));
  }
});
