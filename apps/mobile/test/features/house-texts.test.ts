import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { firstRunChoices } from "../../src/features/onboarding/logic";

/**
 * The phone says why the house's texts are away wherever it says an agent is from the Doug team
 * (docs/adr/doug-0136-sony-video-studio-and-encrypted-craft.md): that line is read in one place, which knows.
 */

const SRC = join(import.meta.dir, "../../src");
const files = [...new Glob("**/*.tsx").scanSync(SRC)];
const read = (f: string) => readFileSync(join(SRC, f), "utf8");

describe("an agent from the house's material, on the phone", () => {
  test("no screen says whose its instructions are without asking whether they are here", () => {
    const saying = files.filter((f) => read(f).includes('"agent.houseInstructions"'));
    expect(saying).toEqual(["features/agents/HouseTexts.tsx"]);
  });

  test("its screens, its profile and Conversas carry the away words", () => {
    for (const f of ["InstructionsScreen", "AgentInfoSheet", "AgentSettingsScreen"])
      expect(read(`features/agents/${f}.tsx`)).toContain("useHouseLine(");
    // The profile says it in a menu row of a few words, beside its note of why it is away.
    expect(read("features/agents/AgentProfileScreen.tsx")).toContain("useHouseRow(");
    expect(read("features/agents/AgentProfileScreen.tsx")).toContain("<HouseAwayNote");
    expect(read("features/chats/ChatsScreen.tsx")).toContain("<HouseTextsNotice");
    // The lab's list keeps what is wrong inside "Hoje".
    expect(read("features/chats/StoppedLine.tsx")).toContain("<HouseTextsNotice flush");
  });
});

describe("the Doug team away, on the phone's team pickers", () => {
  test("a business team standing in is marked, never recommended", () => {
    const gallery = [{ id: "store", name: "Loja", sub: "Pedidos", team: { agents: [] }, basic: true }];
    expect(firstRunChoices(null, gallery, "store")).toMatchObject([{ id: "store", basic: true, recommended: false }]);
  });

  test("every place that makes a template's team says it asked for the basic one", () => {
    for (const f of ["onboarding/OnboardingFlow.tsx", "right-hand/TeamCard.tsx", "onboarding/steps.tsx"])
      expect(read(`features/${f}`)).toMatch(/basic: (chosen\.basic|choices\.find)/);
  });
});

describe("the wallet's screen while the server hasn't reached the wallet", () => {
  test("says so before anything about a server with no wallet, and asks again", () => {
    const screen = read("features/wallet/WalletScreen.tsx");
    expect(screen).toContain("const unreached = walletUnreached(reach.data);");
    expect(screen.indexOf('t("wallet.unreached.title")')).toBeGreaterThan(0);
    expect(screen.indexOf('t("wallet.unreached.title")')).toBeLessThan(screen.indexOf('t("errors.wallet.off")'));
  });
});

describe("what the phone says the wallet pays", () => {
  test("the sentence is built from what the server serves, never a fixed list", () => {
    const screen = read("features/wallet/WalletScreen.tsx");
    expect(screen).toContain("walletEmptyText(t, view)");
    expect(screen).not.toContain('"wallet.empty.text"');
  });
});
