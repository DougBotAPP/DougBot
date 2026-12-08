import { describe, expect, test } from "bun:test";
import { secretPurpose } from "../src/lib/secret-requests";

/* The why on a secret's card says the site once: the card names it under the title (ADR 0273 addendum 2026-12-08). */
describe("secretPurpose", () => {
  const why = "A Meta pediu confirmação de identidade pra gerar o boleto de R$ 1.000.";
  const site = "https://business.facebook.com";

  test("drops the host the server put in brackets at the end", () => {
    expect(secretPurpose({ purpose: `${why} (business.facebook.com)`, site, target: { kind: "site", site } })).toBe(
      why,
    );
  });

  test("reads the site from the target when the request has none of its own", () => {
    expect(
      secretPurpose({ purpose: `${why} (business.facebook.com)`, site: null, target: { kind: "site", site } }),
    ).toBe(why);
  });

  test("keeps a why with no site, or that names another place", () => {
    expect(secretPurpose({ purpose: `${why} (business.facebook.com)`, site: null, target: { kind: "env" } })).toBe(
      `${why} (business.facebook.com)`,
    );
    expect(secretPurpose({ purpose: `${why} (ads.example.com)`, site, target: { kind: "site", site } })).toBe(
      `${why} (ads.example.com)`,
    );
  });
});
