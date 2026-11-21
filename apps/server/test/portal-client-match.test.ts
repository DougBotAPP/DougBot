import { describe, expect, test } from "bun:test";
import { matchPortalClient } from "../scripts/portal-client-match";

const clients = [
  { id: "elmx-capital", name: "Elmx" },
  { id: "fontes", name: "Fontes Invest." },
  { id: "lexeer", name: null },
  { id: "gabrielzim", name: "Gabriel Zim" },
  { id: "gabrielzim-pessoal", name: null },
];

describe("matchPortalClient (portal-client-logo.ts)", () => {
  test("by the shown name or the id, ignoring case, accents and punctuation", () => {
    expect(matchPortalClient(clients, "Elmx").id).toBe("elmx-capital");
    expect(matchPortalClient(clients, "ELMX-CAPITAL").id).toBe("elmx-capital");
    expect(matchPortalClient(clients, "Lexeer").id).toBe("lexeer");
    expect(matchPortalClient(clients, "Gabrielzim").id).toBe("gabrielzim");
    expect(matchPortalClient(clients, "Gabriel Zim").id).toBe("gabrielzim");
  });

  test("failing that, the one client whose name starts with it", () => {
    expect(matchPortalClient(clients, "Fontes").id).toBe("fontes");
    expect(matchPortalClient(clients, "fontes invest").id).toBe("fontes");
  });

  test("none or several is an error that lists the clients", () => {
    expect(() => matchPortalClient(clients, "Acme")).toThrow(/no client: Elmx \(elmx-capital\)/);
    expect(() => matchPortalClient(clients, "Gab")).toThrow(/more than one client/);
  });
});
