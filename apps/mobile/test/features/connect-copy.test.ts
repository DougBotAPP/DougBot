import { expect, test } from "bun:test";
import { featureKeysPtBR } from "../../src/features/i18n/keys.pt-BR";
import { mobileEn } from "../../src/i18n/keys.en";
import { mobilePtBR } from "../../src/i18n/keys.pt-BR";

// The sheet that adds a workspace promises nobody is left behind, so a connect code's question says exactly what it
// replaces (one account of that server, only when the code is another's), never that the person is signed out.

test("a code for a server signed in already never contradicts the add sheet", () => {
  expect(featureKeysPtBR.me.addWorkspaceFoot).toBe("Você não sai de nenhum workspace.");
  for (const words of [mobilePtBR.auth.connect.leave, mobileEn.auth.connect.leave]) {
    expect(words).not.toMatch(/Você sai|signed out/i);
  }
  expect(mobilePtBR.auth.connect.leave).toContain("se for de outra conta");
});
