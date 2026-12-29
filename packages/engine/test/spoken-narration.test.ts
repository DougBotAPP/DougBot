import { describe, expect, test } from "bun:test";
import { needsLocalTools } from "../src";
import { asksForTools } from "../src/quick-ack";
import { createSpokenNarration } from "../src/spoken-narration";

/** The two moments an agent's own words before a call reach the person (docs/adr/doug-0256-agent-rhythm.md). */
function turn(options: { skip?: boolean; since?: number; refuse?: RegExp } = {}) {
  let all = "";
  let from = 0;
  const said: [string, string][] = [];
  const spoken = createSpokenNarration({
    since: options.since ?? 0,
    holdMs: 20,
    skip: options.skip ?? false,
    words: () => ({ text: all.slice(from), from, to: all.length }),
    say: async (text, only) => {
      if (options.refuse?.test(text)) return false;
      said.push([only, text.trim()]);
      return true;
    },
  });
  return {
    said,
    spoken,
    write: (text: string) => {
      all += text;
    },
    call: () => spoken.callStarts(),
    ended: () => {
      from = all.length;
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 40));

describe("what is said on the way", () => {
  test("the opening goes out once; later narration stays on the steps", async () => {
    const t = turn();
    t.write("Vou conferir as notas.");
    t.call();
    t.call();
    t.ended();
    t.write("Agora somo tudo.");
    t.call();
    await settle();
    await t.spoken.end();
    expect(t.said).toEqual([["opening", "Vou conferir as notas."]]);
  });

  test("a turn that ends before the hold needs no opening", async () => {
    const t = turn({ since: Date.now() });
    t.write("Vou ver.");
    t.call();
    await t.spoken.end();
    await settle();
    expect(t.said).toEqual([]);
  });

  test("each message read mid-work gets one answer, with only the words written after it", async () => {
    const t = turn({ skip: true });
    t.write("Rodando o segundo");
    t.spoken.messageRead();
    t.write(" script. É Camberra.");
    t.call();
    t.ended();
    t.write("Sigo com o terceiro.");
    t.call();
    t.ended();
    t.spoken.messageRead();
    t.write("Certo, agora até 3000.");
    t.call();
    await t.spoken.end();
    expect(t.said).toEqual([
      ["answer", "script. É Camberra."],
      ["answer", "Certo, agora até 3000."],
    ]);
  });

  test("words refused for a person leave the moment to the next narration", async () => {
    const t = turn({ refuse: /run_code/ });
    t.write("Chamando run_code.");
    t.call();
    await settle();
    t.ended();
    t.write("Vou montar a planilha.");
    t.call();
    await settle();
    expect(t.said).toEqual([["opening", "Vou montar a planilha."]]);
  });

  test("a silence is filled, with or without a call under way, and never over its own words", async () => {
    for (const wrote of ["", "Vou montar a planilha."]) {
      const said: string[] = [];
      const spoken = createSpokenNarration({
        since: 0,
        holdMs: 60_000,
        silenceMs: 10,
        skip: false,
        words: () => ({ text: wrote, from: 0, to: wrote.length }),
        say: async (text) => said.push(text) > 0,
        silent: async () => "Já vou ver.",
      });
      if (!wrote) spoken.callStarts();
      await settle();
      await spoken.end();
      expect(said).toEqual(wrote ? [] : ["Já vou ver."]);
    }
  });

  test("a line that fails to post never breaks the turn", async () => {
    const spoken = createSpokenNarration({
      since: 0,
      holdMs: 0,
      skip: false,
      words: () => ({ text: "Vou ver.", from: 0, to: 8 }),
      say: () => Promise.reject(new Error("db down")),
    });
    spoken.callStarts();
    await settle();
    await spoken.end();
  });

  test("a text to write back is not tool work", () => {
    const tools = (body: string) => needsLocalTools(body) || asksForTools(body);
    for (const body of ["Escreve 3 legendas e devolve só as legendas", "Me ajuda a responder a Marta"])
      expect(tools(body)).toBe(false);
    for (const body of ["Monta uma planilha com as notas", "Roda o script", "Pesquisa o preço de 3 ferramentas"])
      expect(tools(body)).toBe(true);
  });
});
