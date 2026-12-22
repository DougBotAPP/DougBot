import { expect, test } from "bun:test";
import { createWebToolSource, directPageLookup, type ToolContext } from "../src";
import { pageMeasurement } from "../src/page-parts";

const first = "https://www.rfc-editor.org/rfc/rfc5321.txt";
const second = "https://www.rfc-editor.org/rfc/rfc5322.txt";

test("587cc16f32: files in documented examples keep the reader, local work keeps normal selection", async () => {
  const tools = await createWebToolSource().tools({} as ToolContext);
  for (const name of ["sample", "dados", "a-42"]) {
    for (const example of [
      `No exemplo de transferência para o arquivo ${name}, qual o tamanho em bytes?`,
      `No exemplo para o arquivo ${name}, quantos caracteres cabem?`,
      `In the example of a request for the file ${name}, what is the size?`,
      `In the example for the file ${name}, how many rows are allowed?`,
    ]) {
      const request = `Read ${first} — ${example}`;
      expect(directPageLookup(request, tools)).toBe(true);
      for (const local of ["~/data", "local", "my.csv", "meu arquivo", "logs", "Drive", "a/b"]) {
        expect(directPageLookup(request.replace(name, local), tools)).toBe(false);
      }
      for (const other of [
        "Compare com o arquivo vendas.",
        "Save file x.",
        "Verifique o servidor.",
        "Use o terminal.",
      ]) {
        expect(directPageLookup(`${request} ${other}`, tools)).toBe(false);
      }
    }
  }
});

test("587cc16f32: asking how many units a field can hold stays a reading until another action is requested", async () => {
  const tools = await createWebToolSource().tools({} as ToolContext);
  for (const field of ["um título", "a linha", "o local-part", "a senha"]) {
    for (const noun of ["caracteres", "linhas", "bytes", "palavras"]) {
      for (const limit of ["", " no máximo", " no mínimo"]) {
        const q = `Leia ${first} — Quant${noun.endsWith("as") ? "as" : "os"} ${noun}${limit} pode ter ${field}?`;
        expect(directPageLookup(q, tools)).toBe(true);
        expect(directPageLookup(q, [])).toBe(false);
        for (const work of [
          "Pode mandar o resultado?",
          "Pode verificar isso?",
          "Confira o arquivo local.",
          "Use o terminal.",
          "Compare com o Drive.",
          "Não leia a página.",
        ]) {
          expect(directPageLookup(`${q} ${work}`, tools)).toBe(false);
        }
      }
    }
  }
  for (const phrase of ["em octetos para o local-part", "in bytes for the local-part"]) {
    const q = `Read ${first} — Limit ${phrase}?`;
    expect(directPageLookup(q, tools)).toBe(true);
    for (const term of ["local", "local-storage", "local partition"]) {
      expect(directPageLookup(q.replace("local-part", term), tools)).toBe(false);
    }
  }
});

test("b3d5c4e7c4 dc8290bcd0: a question per source binds each unit only to that normalized address", () => {
  const units = [
    ["em octetos", "octets"],
    ["in characters", "caracteres"],
    ["em dias", "days"],
    ["in grams", "gramas"],
  ] as const;
  for (const [ask, answer] of units) {
    for (const [other, translated] of units) {
      if (answer === translated) continue;
      for (const [a, b] of [
        [first, second],
        [second, first],
      ] as const) {
        for (const sep of [" ", "\r\n", "\t"]) {
          const q = `Read A) ${a}#here — Limit ${ask}?${sep}B) ${b}?word=minutes — Limit ${other}? Cite the text.`;
          const scope = pageMeasurement(q);
          expect(scope?.(a)?.test(`16 ${answer}`)).toBe(true);
          expect(scope?.(a)?.test(`16 ${translated}`)).toBe(false);
          expect(scope?.(`${b}?word=minutes`)?.test(`80 ${translated}`)).toBe(true);
          expect(scope?.(`${b}?word=minutes`)?.test(`80 ${answer}`)).toBe(false);
          expect(scope?.(b)).toBeUndefined();
          expect(scope?.("https://www.rfc-editor.org/")).toBeUndefined();
        }
      }
    }
  }
});

test("mixed units without an unambiguous question at each distinct URL keep the whole opening", () => {
  for (const body of [
    `${first} ${second} How many days and seconds?`,
    `${first} How many days? ${first}#also How many seconds?`,
    `${first} How many days and seconds? ${second} How many words?`,
    `${first} How many days? ${second} What changed? Return it in seconds.`,
    `${first} How many days? ${second} How many seconds? Convert to hours.`,
    `${first} Quantos dias? ${second} Quantos segundos? Converta para horas.`,
    `In hours: ${first} How many days? ${second} How many seconds?`,
    `${first} How many days? https://? ${second} How many seconds?`,
    `${first} How many days? ${second} How many seconds? ${first}/`,
  ]) {
    expect(pageMeasurement(`Read ${body} Quote both.`)).toBeUndefined();
  }
});
