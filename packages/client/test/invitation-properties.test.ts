import { expect, test } from "bun:test";
import { array, bool, exhaust, forAll, int, pick, product, record } from "@dougbot/ui/testing/property";
import { inviteItem, linkFull, linkNeedsAttention, listedPlainLink } from "../src/lib/invite-start";
import {
  chipsFrom,
  invitationExpired,
  inviteRecipients,
  pendingEmails,
  rejectedAddresses,
} from "../src/lib/join-requests";

const iso = (ms: number) => new Date(ms).toISOString();
const day = 86_400_000;
const addresses = ["ana@example.com", "bia@example.com", "cai@example.com", "dan@example.com"];
test("the pending set follows the first expiry, repeated addresses, clock rollback and replacement lists", () => {
  const gen = record({
    email: pick(addresses),
    upper: bool,
    end: int(-4, 4),
    status: pick(["pending", "expired"] as const),
  });
  forAll(array(gen), (rows) => {
    const list = Object.freeze(
      rows.map((r) => ({ ...r, email: r.upper ? r.email.toUpperCase() : r.email, expiresAt: iso(r.end) })),
    );
    for (const now of [-5, -4, 0, 1, 1, 4, 0, -1, -5]) {
      const expected = new Set(rows.filter((r) => r.status === "pending" && r.end > now).map((r) => r.email));
      expect(pendingEmails(list, now)).toEqual(expected);
      expect(pendingEmails(list.slice(1), now)).toEqual(
        new Set(
          rows
            .slice(1)
            .filter((r) => r.status === "pending" && r.end > now)
            .map((r) => r.email),
        ),
      );
      for (const row of list)
        expect(invitationExpired(row, new Date(now))).toBe(row.status === "expired" || row.end <= now);
    }
  });
});

test("3fecdf1ed2: only a listed workspace address still valid at copy time can be reused", () => {
  const choices = product([false, true, undefined], [null, "", "link"], ["bad", iso(-1), iso(0), iso(1)]);
  exhaust(choices, ([plain, url, expiresAt]) => {
    const entry = { id: "a", createdAt: iso(-4), createdBy: null, waiting: 0, plain, url, expiresAt };
    const fallback = { ...entry, id: "b", url: "new", plain: true, expiresAt: iso(5) };
    expect(listedPlainLink([entry, fallback], new Date(0))?.id).toBe(
      plain !== false && url && expiresAt === iso(1) ? entry.id : fallback.id,
    );
    expect(invitationExpired(entry, new Date(0))).toBe(expiresAt !== iso(1));
  });
});

test("94eca6c7a3: capacity includes the last use, urgent time excludes a full day", () => {
  exhaust(
    product([undefined, null, 1, 5], [undefined, 0, 1, 4, 5, 6], [true, undefined] as const, [day - 1, day, day + 1]),
    ([maxUses, uses, neverExpires, end]) => {
      const link = { maxUses, uses, neverExpires, expiresAt: iso(end) };
      const full = typeof maxUses === "number" && typeof uses === "number" && uses >= maxUses;
      expect(linkFull(link)).toBe(full);
      expect(linkNeedsAttention(link, new Date(0))).toBe(full || (!neverExpires && end < day));
    },
  );
});

test("b094eb0c7a: pasted names and an uncommitted draft preserve first occurrence and only errors remain for correction", () => {
  forAll(record({ emails: array(pick(addresses)), split: int(0, 20), bad: bool }), ({ emails, split, bad }) => {
    const text = emails.map((e, i) => [`Ana Silva <${e}>`, `MAILTO:${e.toUpperCase()}`, `"${e}"`][i % 3]);
    if (bad) text.push("oops@");
    const chips = chipsFrom(text.slice(0, split).join(", "), []);
    const result = inviteRecipients(
      chips,
      text.slice(split).join("; "),
      [{ email: "ANA@example.com" }],
      ["ana", "bia"].map((name) => ({ email: `${name}@example.com`, expiresAt: iso(8e15), status: "pending" })),
      "Cai@example.com",
    );
    const unique = [...new Set(emails)];
    expect(result.all.map((c) => c.email)).toEqual(bad ? [...unique, "oops@"] : unique);
    expect(result.bad).toBe(bad);
    expect(result.leftOut).toBe(unique.some((e) => !e.startsWith("dan")));
    expect(result.ready.map((c) => c.email)).toEqual(unique.filter((e) => e.startsWith("dan")));
    expect(result.stateOf({ email: "ana@example.com", valid: true })).toBe("member");
    for (const status of ["invited", "invalid_email", "already_member", "already_invited"] as const) {
      const { remaining } = rejectedAddresses(result.ready.map(({ email }) => ({ email, status })));
      const retry = remaining(result.all);
      expect(retry).toEqual(
        result.all
          .filter((c) => !c.valid || (status === "invalid_email" && result.ready.includes(c)))
          .map((c) => ({ ...c, valid: false })),
      );
      expect(inviteRecipients(retry, "", [], []).ready).toEqual([]);
    }
  });
});

test("invitation pickers retain first-match semantics across the indexing threshold", () => {
  forAll(array(pick(["a", "b", "constructor", "__proto__"]), { max: 60 }), (ids) => {
    const list = ids.map((id, i) => ({ id, name: String(i) }));
    for (const id of [...new Set(ids), "missing"]) expect(inviteItem(list, id)).toBe(list.find((r) => r.id === id));
  });
});
