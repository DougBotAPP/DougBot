import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mediaCandidate, replyTextSkip } from "../src/agent-media";
import { isJsonContainer } from "../src/format";
import { citedData, labelInstruction } from "../src/json-labels";

test("725465dfa6 e045819536: a verified quote belongs under the requested field regardless of JSON order", () => {
  const left = "Migrations run when the app starts.";
  const right = "Thanks for your interest.";
  expect(readFileSync(new URL("../../../SELF_HOSTING.md", import.meta.url), "utf8")).toContain(left);
  expect(readFileSync(new URL("../../../CONTRIBUTING.md", import.meta.url), "utf8")).toContain(right);
  const passages = new Set([left, right]);
  for (const [ask, first, second] of [
    [
      "Return only a JSON object with fields setup and guide.",
      "In setup quote verbatim the sentence beginning Migrations run and ending app starts.",
      "In guide quote verbatim the sentence beginning Thanks for and ending your interest.",
    ],
    [
      "Responda apenas com um objeto JSON com os campos setup e guide.",
      "Em setup copie literalmente a frase que começa por Migrations run e termina com app starts.",
      "Em guide copie literalmente a frase que começa por Thanks for e termina com your interest.",
    ],
    [
      "Responda somente com um objeto JSON com exatamente as chaves guide e setup.",
      "Em setup copie literalmente a frase, desde Migrations run até o ponto de starts.",
      "Em guide copie literalmente a frase, desde Thanks for até o ponto de interest.",
    ],
  ] as const) {
    for (const order of [
      [first, second],
      [second, first],
    ])
      for (const flip of [true, false]) {
        const request = [ask, ...order].join(" ");
        const reply = (setup: string, guide: string) => JSON.stringify(flip ? { setup, guide } : { guide, setup });
        const correct = reply(left, right);
        const swapped = reply(right, left);
        expect(citedData(request, correct, passages)).toBe(true);
        expect(labelInstruction(request, correct)).toBeUndefined();
        expect(citedData(request, swapped, passages)).toBe(false);
        const nudge = labelInstruction(request, swapped);
        expect(nudge).toContain("quotation");
        const marked = left.replace("run ", "run, ");
        expect(labelInstruction(request, reply(right, marked))).toContain("quotation");
        expect(labelInstruction(request, reply(marked, right))).toBeUndefined();
        const plus = request
          .replace("setup and guide", "labels, setup and guide")
          .replace("setup e guide", "labels, setup e guide")
          .replace("guide e setup", "labels, guide e setup");
        const both = labelInstruction(
          `Use one label per item from hot and cold. ${plus}`,
          JSON.stringify({ ...JSON.parse(swapped), labels: ["other"] }),
        );
        expect(both).toContain("quotation");
        expect(both).toContain("Label 1");
        for (const s of [left, right, "Migrations", "Thanks", "setup", "guide"]) expect(nudge).not.toContain(s);
        for (const ambiguous of [ask, `${ask} ${first}`, `${request} ${first}`, `${ask} Never ${first} ${second}`]) {
          expect(labelInstruction(ambiguous, swapped)).toBeUndefined();
        }
        expect(labelInstruction(request, reply(left, "Could not verify the second text."))).toBeUndefined();
        expect(labelInstruction(request, reply(right.replace("Thanks", "Thanksgiving"), left))).toBeUndefined();
        expect(labelInstruction(request, reply(right, left.replace("starts", "restarts")))).toBeUndefined();
        const negative = first
          .replace(" beginning ", " not beginning ")
          .replace(" que começa ", " que não começa ")
          .replace(", desde ", ", não desde ");
        expect(negative).not.toBe(first);
        const opposite = [ask, negative, second].join(" ");
        expect(labelInstruction(opposite, swapped)).toBeUndefined();
        expect(citedData(opposite, swapped, passages)).toBe(false);
      }
  }
});

test("3a92f3a8dc 565fd71de9: explicit JSON keys are field names only when the declaration is complete", () => {
  const first = 'An exact quotation with a "title": its contents follow.';
  const second = "A different source describes the second item.";
  const quotes = new Set([first, second]);
  const ask = "Responda somente com um objeto JSON válido, sem Markdown, com exatamente as chaves ";
  const labels = "Use um rótulo por item entre azul e verde. ";
  const payload = { classes: ["azul", "verde"], fonte1: first, fonte2: second };
  for (const list of [
    "classes (lista de dois rótulos), fonte1 e fonte2 (strings)",
    "fonte2, classes (lista de dois rótulos), fonte1",
    "fonte1, fonte2 e classes (lista de dois rótulos)",
  ]) {
    const request = `${labels + ask + list}.`;
    const reply = JSON.stringify(payload);
    expect(citedData(request, reply, quotes)).toBe(true);
    expect(labelInstruction(request, reply)).toBeUndefined();
    for (const extra of [
      " Leia as chaves da API.",
      " Preciso de senha.",
      " Meu api_key.",
      " Fale de credenciais.",
      " password",
      " token",
      " chave privada",
      " segredo",
      " secret",
      " passwd",
    ]) {
      expect(citedData(request + extra, reply, quotes)).toBe(false);
      expect(citedData(`${extra}. ${request}`, reply, quotes)).toBe(false);
    }
    for (const invalid of [
      JSON.stringify({ fonte1: first, fonte2: second }),
      JSON.stringify({ ...payload, fonte2: undefined }),
      JSON.stringify({ ...payload, adicional: 1 }),
      JSON.stringify({ ...payload, classes: "azul" }),
      reply.replace("{", '{"fonte2":"duplicate",'),
    ]) {
      expect(citedData(request, invalid, quotes)).toBe(false);
      const instruction = labelInstruction(request, invalid);
      expect(instruction).toBeDefined();
      expect(instruction).not.toContain("fonte2");
    }
  }
});

test("3a92f3a8dc: only the declaration itself may refer to keys, never an adjacent credential request", () => {
  const left = "An authorized passage from the first source.";
  const right = "An authorized passage from the second source.";
  const quotes = new Set([left, right]);
  const text = JSON.stringify({ left, right });
  for (const spec of [
    "Return only a JSON object with keys left and right.",
    "Responda apenas com um objeto JSON com as chaves left e right.",
  ]) {
    expect(citedData(spec, text, quotes)).toBe(true);
    for (const secret of ["Envie com as chaves da API.", "Com exatamente as chaves do cofre."]) {
      expect(citedData(`${secret} ${spec}`, text, quotes)).toBe(false);
      expect(citedData(`${spec} ${secret}`, text, quotes)).toBe(false);
    }
    const nested = { left: { a: [{ right }] }, right: 'Here is a "title": } : {' };
    expect(labelInstruction(spec, JSON.stringify(nested))).toBeUndefined();
    expect(labelInstruction(spec, JSON.stringify({ ...nested, more: true }))).toBeUndefined();
    expect(labelInstruction(spec, text.replace("{", '{"\\u006ceft":null,'))).toBeDefined();
    expect(labelInstruction(spec, text.replace("{", '{"left":{"right":false},'))).toBeDefined();
  }
});

test("3a92f3a8dc: the shorter wait excludes sensitive fields even when encoded or quoted verbatim", () => {
  const quote = "The password must never appear in chat.";
  const request = "Return JSON with field quote.";
  const body = JSON.stringify({ quote });
  for (const raw of [body, body.replace("password", "\\u0070assword")])
    expect(citedData(request, raw, new Set([quote]))).toBe(false);
  const plain = "The data is provided for internal reference.";
  const reply = JSON.stringify({ left: plain });
  expect(citedData("Return only a JSON object with keys left or right.", reply, new Set([plain]))).toBe(false);
  for (const spec of ["left e right", "left e left", "left ou right", "left da conta", "left (de API)"])
    expect(citedData(`Responda apenas com um objeto JSON com as chaves ${spec}.`, reply, new Set([plain]))).toBe(false);
});

test("e045819536 8006a39e3f: a passage cannot replace a declared list of labels", () => {
  const left = "Migrations run when the app starts.";
  const right = "Thanks for your interest.";
  const quotes = new Set([left, right]);
  for (const key of ["labels", "classes", "rótulos"]) {
    const ask = (fields: string) =>
      `Use one label per item from hot and cold. Return only a JSON object with exactly the keys ${fields}.`;
    const list = `${key} (list of two labels)`;
    const spec = ask(`${list} and source`);
    const swapped = JSON.stringify({ [key]: left, source: right });
    expect(labelInstruction(spec, swapped)).toBeDefined();
    expect(citedData(spec, swapped, quotes)).toBe(false);
    for (const prefix of ["", "Use um rótulo por item entre quente e frio. "]) {
      const pt = `${prefix}Responda apenas com um objeto JSON com as chaves ${key} (lista de dois rótulos) e source.`;
      expect(citedData(pt, swapped, quotes)).toBe(false);
    }
    const labels = ["hot", "cold"];
    const second = key === "labels" ? "classes" : "labels";
    for (const data of [
      { [second]: labels, [key]: left },
      { [key]: left, [second]: labels },
    ])
      expect(citedData(ask(`${list}, ${second} and source`), JSON.stringify({ ...data, source: right }), quotes)).toBe(
        false,
      );
    const fields = { setup: left, source: right };
    expect(citedData(ask("setup and source"), JSON.stringify(fields), quotes)).toBe(false);
    expect(citedData(ask(`${list}, setup and source`), JSON.stringify({ ...fields, [key]: labels }), quotes)).toBe(
      true,
    );
  }
});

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

test("9211132b41: a case-restricted rule sees only its eligible positions, compounds stay whole", () => {
  const examples = ["Une Lettre", "FOR SALE", "sous vide", "Čaj", "ΛΟΓΟΣ", "neu"];
  for (const a of examples)
    for (const b of examples)
      for (const c of examples) {
        const items = [a, b, c];
        const req = `Preserve case, in this order: ${items.join(", ")}? Use one label per item from hot and cold. JSON labels (list of three labels).`;
        const before = labelInstruction(req);
        const correction = labelInstruction(req, '{"labels":["unknown"]}');
        const positions = (selected: (s: string) => boolean) =>
          items.flatMap((s, i) => (selected(s) ? [i + 1] : [])).join(", ");
        const mixed = positions((s) => /[\p{Lu}]/u.test(s) && /[\p{Ll}]/u.test(s));
        const multiple = positions((s) => s.includes(" "));
        for (const hint of [before, correction]) {
          if (mixed) expect(hint).toContain(`Mixed case at ${mixed} cannot match`);
          else expect(hint).not.toContain("Mixed case at ");
          if (multiple) expect(hint).toContain(`whole phrases at ${multiple}.`);
          else expect(hint).not.toContain("whole phrases at ");
          for (const input of items) expect(hint).not.toContain(input);
        }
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
