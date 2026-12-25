import { describe, expect, test } from "bun:test";
import { workShown } from "../src/continuation";
import { wordGroups } from "../src/tool-loading";
import { isCore, presentTools, toolGroupKey, WORD_GROUPS } from "../src/tools/directory";

/** What a finished run no longer pays for twice (docs/adr/0043, addendum of 2026-12-23). */

const run = (over: Partial<Parameters<typeof workShown>[0]> = {}) => ({
  request: "Audite o projeto em `src/`, corrija os bugs e rode `bun test`.",
  reply: "Corrigi o cálculo de frete e a suíte passou. Riscos latentes: `dates` não valida o formato.",
  tried: [
    "read_file(src/a.ts) → …",
    "run_code(p.write_text(s)) → exit code 0 (0 s)",
    "run_code(bun test) → exit code 0 5 pass",
  ],
  ...over,
});

describe("work that stands in the run's own calls isn't sent back to be proven", () => {
  test("a finished reply is done for both verdicts", () => {
    expect(workShown(run(), "continue")).toBe(true);
    expect(workShown(run(), "unbacked")).toBe(true);
  });

  test("sums that say what was paid aren't a claim of having paid", () => {
    expect(workShown(run({ reply: "Validei USD 9.300 devidos e USD 7.300 pagos aos prestadores." }), "unbacked")).toBe(
      true,
    );
    for (const reply of ["Paguei a fatura.", "Pagamento efetuado.", "I've paid the invoice."])
      expect(workShown(run({ reply }), "unbacked")).toBe(false);
  });

  test.each([
    ["leaves work for later (pt)", { reply: "Corrigi o frete. Vou rodar os testes em seguida." }],
    ["leaves work for later (en)", { reply: "Fixed the shipping rule. I'll run the tests next." }],
    ["leaves work for later (es)", { reply: "Corregí el envío. Voy a ejecutar las pruebas." }],
    ["says what it couldn't", { reply: "Corrigi o frete, mas não consegui rodar os testes." }],
    ["stops midway", { reply: "Corrigi o frete. Agora os testes:" }],
    [
      "ends on a failed call",
      { tried: ["run_code(x) → exit code 0", "run_code(bun test) → run_code bash: exit code 1 (0 s)"] },
    ],
    ["did no work", { tried: ["read_file(src/a.ts) → …"] }],
    ["was asked to send it", { request: "Faz o relatório e manda pra Ana" }],
    ["is in a script these words don't read", { reply: "修正しました。次にテストを実行します。" }],
  ])("%s: the judge's `continue` stands", (_name, over) => {
    expect(workShown(run(over), "continue")).toBe(false);
  });

  test.each([
    "Relatório salvo e enviado para a Ana.",
    "Done, and I emailed it to the client.",
    "Listo, publiqué el post.",
    "Criei a imagem da capa.",
  ])("a claim no script can back stays held: %s", (reply) => {
    expect(workShown(run({ reply }), "unbacked")).toBe(false);
  });
});

describe("the tools a person's own words call for", () => {
  const tool = (name: string) => ({ name, scope: "", description: name, inputSchema: { type: "object" } }) as never;
  const all = [...Object.values(WORD_GROUPS), "react"].map(tool);

  test("each is out of the first list, and in it once its group is loaded", () => {
    const first = presentTools(all, () => false, []).map((t) => t.name);
    for (const [group, name] of Object.entries(WORD_GROUPS)) {
      expect(isCore(tool(name)), name).toBe(false);
      expect(toolGroupKey(tool(name))).toBe(group);
      expect(first).not.toContain(name);
      expect(presentTools(all, () => false, [group]).map((t) => t.name)).toContain(name);
    }
    expect(first).toContain("react");
    expect(first).toContain("use_tool");
  });

  test.each([
    ["aprovado, pode postar tudo", ["approvals"]],
    ["não me pede um por um", ["approvals"]],
    ["approve them all", ["approvals"]],
    ["compra duas caixas dessa", ["purchases"]],
    ["pay the invoice", ["purchases"]],
    ["faz uma enquete com as datas", ["polls"]],
    ["start a poll for the team", ["polls"]],
    ["bom dia", []],
    ["Audite o projeto inteiro em `src/` e rode os testes", []],
  ] as const)("%s", (message, groups) => {
    expect(wordGroups(message)).toEqual([...groups]);
  });
});

test("what these words read is read in linear time, however long the text", () => {
  const texts = ["a".repeat(200_000), "ainda ".repeat(40_000), "→ ".repeat(100_000), "não ".repeat(50_000)];
  const started = performance.now();
  for (const text of texts) {
    wordGroups(text);
    for (const verdict of ["continue", "unbacked"] as const) {
      workShown(run({ request: text, reply: text }), verdict);
      workShown(run({ reply: text, tried: [`run_code(${text}) → exit code 0`] }), verdict);
    }
  }
  expect(performance.now() - started).toBeLessThan(1_000);
});
