import { describe, expect, test } from "bun:test";
import { matchPortalClient } from "../scripts/portal-client-match";

const clients = [
  { id: "acme-capital", name: "Acme" },
  { id: "globex", name: "Globex Inc." },
  { id: "aurora", name: null },
  { id: "anaribeiro", name: "Ana Ribeiro" },
  { id: "gabrielzim-pessoal", name: null },
];

describe("matchPortalClient (portal-client-logo.ts)", () => {
  test("by the shown name or the id, ignoring case, accents and punctuation", () => {
    expect(matchPortalClient(clients, "Acme").id).toBe("acme-capital");
    expect(matchPortalClient(clients, "ACME-CAPITAL").id).toBe("acme-capital");
    expect(matchPortalClient(clients, "Aurora").id).toBe("aurora");
    expect(matchPortalClient(clients, "Gabrielzim").id).toBe("gabrielzim");
    expect(matchPortalClient(clients, "Ana Ribeiro").id).toBe("anaribeiro");
  });

  test("failing that, the one client whose name starts with it", () => {
    expect(matchPortalClient(clients, "Fontes").id).toBe("fontes");
    expect(matchPortalClient(clients, "globex inc").id).toBe("globex");
  });

  test("none or several is an error that lists the clients", () => {
    expect(() => matchPortalClient(clients, "Acme")).toThrow(/no client: Acme \(acme-capital\)/);
    expect(() => matchPortalClient(clients, "Gab")).toThrow(/more than one client/);
  });
});
