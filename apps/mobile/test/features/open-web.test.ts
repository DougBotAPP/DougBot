import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "..", "..", "src");
const src = (path: string) => readFileSync(join(SRC, path), "utf8");

describe("a screen the app has opens in the app", () => {
  test("a screen the app has opens here: Abrir cards, the AI step's computer and links in messages", () => {
    for (const file of ["features/ai/OfferCard.tsx"]) {
      expect([file, src(file).includes("openWebPath")]).toEqual([file, true]);
    }
    expect(src("features/me/DeleteAccountScreen.tsx")).not.toContain("openWebPath");
    // The AI step's computer has its own screen in the app now.
    expect(src("features/ai/ConnectAi.tsx")).toContain('router.push("/computer-setup" as never)');
    for (const file of [
      "features/ai/OfferCard.tsx",
      "features/ai/ConnectAi.tsx",
      "features/me/DeleteAccountScreen.tsx",
    ]) {
      expect([file, /(?:openPage|openLink)\(`\$\{serverUrl\(\)\}\/org\//.test(src(file))]).toEqual([file, false]);
    }
    expect(src("features/chat/MessageSpans.tsx")).toContain("ownLinkHref(");
    // `openWebPath` resolves native routes first and respects `webPathOpensHere` (`store-rules.ts`).
    const openWeb = src("features/links/open-web.ts");
    expect(openWeb).toContain("if (!webPathOpensHere(path)) return;");
    expect(openWeb).toContain("appLinkFromUrl(url)");
    // On iOS, neither OfferCard nor notifications offer or open `/settings/billing`.
    for (const file of [
      "features/ai/OfferCard.tsx",
      "features/activity/ActivityScreen.tsx",
      "features/island/NoticeIsland.tsx",
      "providers/push.tsx",
    ]) {
      expect([file, src(file).includes("webPathOpensHere(")]).toEqual([file, true]);
    }
  });

  test("Editar antes on an agent's proposal opens the app's own screen, never the website in the browser", () => {
    const card = src("features/agents/ProposalCard.tsx");
    expect(card).toContain("const edit = () => openProposalEdit(messageId);");
    expect(card).toContain('pathname: "/agent-proposal/[id]"');
    expect(card).not.toContain("openSitePath");
    expect(card).not.toContain("newAgentSitePath");
    const screen = src("features/agents/ProposalEditScreen.tsx");
    expect(screen).toContain("useCreateProposedAgent");
    expect(screen).not.toContain("openSitePath");
  });
});
