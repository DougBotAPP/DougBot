import { expect, test } from "bun:test";
import { browser, createTestServer, ORIGIN } from "./harness";

test("73472460bf, 4ac5d1365f, 73ebd243c8: each landing action keeps its origins and quotas across internal proxy hops", async () => {
  const landing = "https://landing.example";
  const t = await createTestServer({ env: { LANDING_URL: landing } });
  try {
    const request = browser(t);
    const calls: [string, number, number][] = [];
    const limiter = t.adapters.rateLimiter;
    const consume = limiter.consume.bind(limiter);
    limiter.consume = async (key, rule) => {
      calls.push([key, rule.limit, rule.windowMs]);
      return consume(key, rule);
    };
    const form = {
      name: "Ana",
      email: "bad",
      whatsapp: "+5511912345678",
      company: "Company",
      teamSize: "6-20",
      consent: true,
    };
    const link = { token: "bad" };
    for (const [path, key, json, total] of [
      ["waitlist", "waitlist", form, 500],
      ["partners/waitlist", "partner-waitlist", form, 500],
      ["companies", "company-request", form, 200],
      ["waitlist/confirm", "waitlist-confirm", link, 0],
      ["companies/confirm", "company-request-confirm", link, 0],
      ["companies/delete", "company-request-delete", link, 0],
    ] as const) {
      for (const origin of [null, "https://other.example", landing, ORIGIN]) {
        const allowed = origin === ORIGIN || (origin === landing && !path.startsWith("companies"));
        for (const [i, suffix] of ["", ", 10.1.2.3", ", 100.64.0.2, 192.168.1.1", ", 172.31.0.1, ::1"].entries()) {
          const address = `203.0.113.${i + 1}`;
          calls.length = 0;
          const response = await request(`/api/${path}`, {
            json,
            origin,
            headers: { "x-forwarded-for": address + suffix },
          });
          // A malformed form is validated after the form quota and before the address's email quota.
          expect(response.status).toBe(allowed ? 400 : 403);
          const expected: [string, number, number][] = [];
          if (allowed) {
            expected.push([`${key}:${address}`, total ? 10 : 30, 3600000]);
            if (total) expected.push([`${key}:all`, total, 3600000]);
          }
          expect(
            calls.filter(
              ([name]) =>
                name.startsWith("waitlist") || name.startsWith("partner-waitlist") || name.startsWith("company-"),
            ),
          ).toEqual(expected);
        }
      }
    }
    expect(t.email.sent).toEqual([]);
  } finally {
    await t.close();
  }
});
