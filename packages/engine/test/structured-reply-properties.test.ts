import { expect, test } from "bun:test";
import { mediaCandidate, replyTextSkip } from "../src/agent-media";
import { isJsonContainer } from "../src/format";
import { citedData, labelInstruction } from "../src/json-labels";

test("f2f4f598dd b6a2141f9b: the short review only covers quoted fields and explicit choices", () => {
  const a = 'The first document says "alpha" in English.';
  const b = "A different source describes the second item.";
  const quotes = new Set([a, b]);
  const ask = "Return JSON with first and second. Use one label per item from hot and cold. List of two labels.";
  const answer = { first: a, second: b };
  for (const labels of [
    ["hot", "cold"],
    ["cold", "cold"],
  ]) {
    for (const spacing of [0, 2]) {
      const body = JSON.stringify({ ...answer, labels }, null, spacing);
      expect(citedData(ask, body, quotes)).toBe(true);
      expect(citedData(ask.replace("JSON", "text"), body, quotes)).toBe(false);
      expect(citedData(ask, body, new Set([a]))).toBe(false);
      expect(citedData(ask, body.replace("{", '{"first":"Unverified",'), quotes)).toBe(false);
      expect(citedData(ask, body.replace("first", "extra"), quotes)).toBe(false);
    }
  }
  expect(citedData(ask, JSON.stringify(answer), quotes)).toBe(true);
  for (const invalid of [
    null,
    1,
    true,
    "hot",
    { second: b },
    [a],
    ["hot"],
    ["hot", "new"],
    [],
    ["cold", "hot", "hot"],
  ]) {
    expect(citedData(ask, JSON.stringify({ ...answer, labels: invalid }), quotes)).toBe(false);
    expect(citedData(ask, JSON.stringify({ ...answer, second: invalid }), quotes)).toBe(false);
  }
  for (const bad of ["{}", "{", "[]", JSON.stringify({ labels: ["hot", "cold"] }), JSON.stringify({ first: a })])
    expect(citedData(ask, bad, quotes)).toBe(false);
});

test("8006a39e3f 961aae3bb1: preserve explicit case and order without copying any item or inferring its label", () => {
  const rows = [
    ["ÁGUA", "upper"],
    ["fluxo", "lower"],
    ["Vento", "mixed"],
    ["São Paulo", "mixed"],
    ["ÉTÉ CHAUD", "upper"],
    ["προϊόν", "lower"],
    ["ПРИМЕР", "upper"],
    ["e\u0301cole", "lower"],
  ] as const;
  for (const [prefix, tail] of [
    [
      "Preservando a caixa, nesta ordem: ",
      "Use um rótulo por item entre azul e verde. JSON classes (lista de três rótulos).",
    ],
    [
      "Preserve case, in this order: ",
      "Use one label per item from azul and verde. JSON labels (list of three labels).",
    ],
  ] as const) {
    const request = (list: string) => `${prefix}${list}? ${tail}`;
    for (const a of rows)
      for (const b of rows)
        for (const c of rows) {
          const inputs = [a, b, c];
          const req = request(inputs.map((e) => e[0]).join(", "));
          const hint = labelInstruction(req);
          expect(hint).toContain(`Input case by position: ${inputs.map((e, i) => `${i + 1}=${e[1]}`).join(", ")}.`);
          for (const word of [...inputs.map((e) => e[0]), "azul", "verde"]) expect(hint).not.toContain(word);
          expect(labelInstruction(req, '{"classes":["verde","azul","azul"]}')).toBeUndefined();
        }
    for (const list of ["a, b", "a, b, c, d", "x, 2, z", "a, 水, b", "x, @person, z", "x, a\nb, y", "a, b, \u200bz"]) {
      expect(labelInstruction(request(list))).not.toContain("Input case");
    }
    expect(labelInstruction(request("A, b, Cd").replace(prefix, "Which items: "))).not.toContain("Input case");
    for (const other of [
      "Do not preserve case: ",
      "Don't preserve the case: ",
      "Não preserve a caixa: ",
      "Sem estar preservando a caixa: ",
      "Not case-sensitive: ",
      "Preserve case only for comments, ignore case for input: ",
      "Preserve case in these examples: ",
    ]) {
      expect(labelInstruction(request("A, b, Cd").replace(prefix, other))).not.toContain("Input case");
    }
    expect(labelInstruction(`${request("A, b, Cd")} ${prefix}X, w, Z?`)).not.toContain("Input case");
  }
});

function eligible(body: string) {
  return mediaCandidate(
    {
      authorType: "agent",
      authorAgentId: "agent",
      agentRunId: "run",
      body,
      meta: {},
      mentionedAgentIds: [],
      deletedAt: null,
    },
    { kind: "channel", dmKey: null, archivedAt: null },
  );
}

test("617f936bab: a row of named measurements stays work even if it is short and followed by sources", () => {
  for (const gap of [" ", "   ", "\t"])
    for (const separator of ["=", " = "])
      for (const value of ["0", "-964", "+18", "2.75", "1,5", "1.04e-5"])
        for (const tail of ["", "\n\n“Reference values”", "\r\nSource 1\r\nSource 2"]) {
          const text = `total_bytes${separator}1500${gap}Δ${separator}${value}${tail}`;
          expect(replyTextSkip(text)).toBe("dense");
          expect(eligible(text)).toBe(false);
        }
  expect(eligible('A=512 B=1428 D=916\n\n"The data field is from zero to 512 bytes long."')).toBe(false);
});

test("617f936bab 48509d214b: JSON answers need no spontaneous reaction, and prose still gets a choice", () => {
  for (const input of [{}, [], { answer: "Feito!" }, [1, false, "ok"], [{ status: "done" }]])
    for (const n of [0, 2, 4]) {
      const text = JSON.stringify(input, null, n);
      expect(replyTextSkip(text)).toBe("dense");
      expect(eligible(text)).toBe(false);
    }
  for (const prose of [
    "Pronto, 3 de 3! 🎉",
    "Fiz x=1 e y=2, deu certo!",
    "x=1 y=2 agora deu certo!",
    "Olá!\nx=1 y=2",
    "1 + 1 = 2",
    "[feito]",
    "[sim](https://example.org)",
    "{abraço}",
    "A=1",
    "🥳",
  ]) {
    expect(replyTextSkip(prose)).toBeNull();
    expect(eligible(prose)).toBe(true);
  }
});

test("961aae3bb1: a raw control in a JSON key or value must not escape review or invite media", () => {
  for (const draftRequest of [
    "Use um rótulo por tarefa entre aberto e pronto. JSON classes.",
    "Responda somente com um objeto JSON válido, sem Markdown.",
    "Return only a valid JSON object.",
  ])
    for (let i = 0; i < 32; i++) {
      const bad = String.fromCharCode(i);
      for (const [k, v] of [
        [`ch${bad}ave`, "valor"],
        ["chave", `va${bad}lor`],
      ] as const) {
        const valid = JSON.stringify({ [k]: v, classes: ["pronto"] }, null, 2);
        const broken = valid.replace(JSON.stringify(bad).slice(1, -1), bad);
        expect(isJsonContainer(valid)).toBe(true);
        expect(isJsonContainer(broken)).toBe(false);
        expect(eligible(valid)).toBe(false);
        expect(eligible(broken)).toBe(false);
        expect(labelInstruction(draftRequest, valid)).toBeUndefined();
        const correction = labelInstruction(draftRequest, broken);
        expect(correction).toContain("invalid JSON");
        expect(correction).not.toContain(k);
        expect(correction).not.toContain(v);
      }
    }
  const draft = '{"key":"abc\ndef"}';
  for (const request of ["Show a JSON example.", "Do not return only a valid JSON object.", "Explain this."])
    expect(labelInstruction(request, draft)).toBeUndefined();
  for (const prose of ["{ok}", '{"hi"}', '{"hi":', 'Text {"k":"v"}', "[link](https://example.org)"]) {
    expect(eligible(prose)).toBe(true);
    expect(labelInstruction("Return only a valid JSON object.", prose)).toBeUndefined();
  }
});
