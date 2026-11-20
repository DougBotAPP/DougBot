import { describe, expect, test } from "bun:test";
import { ptBR } from "@dougbot/i18n";
import i18next from "i18next";
import { replyHasWork, replyWork } from "../src/lib/reply-details";
import { barStep, toolItemsLive, toolPhrase, waitStep } from "../src/lib/work";
import type { LiveWork } from "../src/realtime/streams";

const i18n = i18next.createInstance();
await i18n.init({ lng: "pt-BR", resources: { "pt-BR": { translation: ptBR } }, interpolation: { escapeValue: false } });
const t = i18n.t;

const call = (over: Partial<Extract<LiveWork, { kind: "call" }>> = {}): LiveWork =>
  ({
    kind: "call",
    id: "k1",
    tool: "read_file",
    connector: null,
    detail: "src/auth/refresh.ts",
    code: null,
    output: [],
    running: true,
    since: 1000,
    ...over,
  }) as LiveWork;

const off = { showActivity: false };
const on = { showActivity: true };
const worked = { work: { steps: 2, calls: [{ name: "run_code" }, { name: "create_issue" }], durationMs: 5000 } };

describe("how a reply shows the work behind it (ADR doug-0046)", () => {
  test("a person who turned the steps on sees them; otherwise they fold behind Ver detalhes", () => {
    expect(replyWork(on, { meta: worked })).toBe("shown");
    expect(replyWork(off, { meta: worked })).toBe("folded");
    // Off by default, and with a server that doesn't send the setting.
    expect(replyWork(undefined, { meta: worked })).toBe("folded");
  });

  test("nothing behind the reply: no link", () => {
    expect(replyWork(off, { meta: {} })).toBe("none");
    expect(replyWork(off, { meta: { work: { steps: 0, calls: [], durationMs: null } } })).toBe("none");
    // A lone quick read that only fed the answer says nothing the reply doesn't.
    const quiet = { work: { steps: 1, calls: [{ name: "search_context" }], durationMs: 300, ms: 300 } };
    expect(replyWork(off, { meta: quiet })).toBe("none");
  });

  test("the screens' trails alone are enough, and calls their cards show don't count twice", () => {
    expect(replyHasWork({ trails: 2 })).toBe(true);
    const browsed = { work: { steps: 2, calls: [{ name: "browser_open", n: 2 }], durationMs: 4000 } };
    expect(replyHasWork({ meta: browsed, skipScreens: ["browser"] })).toBe(false);
    expect(replyHasWork({ meta: browsed, skipScreens: ["browser"], trails: 2 })).toBe(true);
  });

  test("the live steps the app still holds decide over the saved summary", () => {
    expect(replyHasWork({ items: toolItemsLive([call({ running: false })], true) })).toBe(true);
    expect(replyHasWork({ items: [] })).toBe(false);
  });
});

describe("the working line in simple words (ADR doug-0046)", () => {
  test("simple: the verb alone, no file, address or the brain's own words for the call", () => {
    expect(waitStep(t, [call()])).toBe("Mexendo nos arquivos do PC · refresh.ts…");
    expect(waitStep(t, [call()], undefined, true)).toBe("Mexendo nos arquivos do PC…");
    expect(
      waitStep(t, [call({ tool: "browser_navigate", detail: "https://console.example.com/x" })], undefined, true),
    ).toBe("Usando o navegador…");
    expect(waitStep(t, [call()], { tool: "Bash", said: "Run git status" }, true)).toBe("Mexendo nos arquivos do PC…");
  });

  test("simple: a command's own name reads as running a command", () => {
    const step = barStep(
      t,
      { status: "thinking", work: [call({ tool: "Bash", detail: "git status" })], startedAt: 0, workingSince: 0 },
      "pt-BR",
      0,
      true,
    );
    expect(step).not.toContain("git");
  });
});

describe("the opened steps in simple words (ADR doug-0046)", () => {
  test("a command's name and a tool's own name never show on simple screens", () => {
    const ran = { kind: "runningCommand" as const, app: "git", tool: "Bash", state: "done" as const };
    expect(toolPhrase(t, ran)).toContain("git");
    expect(toolPhrase(t, ran, "pt-BR", true)).toBe("Rodou um comando");
    expect(toolPhrase(t, { ...ran, state: "fail" }, "pt-BR", true)).not.toContain("git");
    const odd = { kind: "usingTool" as const, tool: "mcp__acme__sync_ledger_v2", state: "done" as const };
    expect(toolPhrase(t, odd, "pt-BR", true)).toBe("Usou 1 ferramenta");
    expect(toolPhrase(t, odd, "pt-BR", true)).not.toMatch(/ledger|acme|mcp/i);
  });
});
