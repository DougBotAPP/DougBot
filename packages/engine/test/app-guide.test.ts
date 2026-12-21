import { expect, mock, test } from "bun:test";
import { controls, guideCases } from "../eval/desktop/fixtures/guide";
import { createAppGuide } from "../src/desktop/app-guide";
import type { JudgeAnswer, JudgeRequest } from "../src/judge";
import type { ToolContext } from "../src/tools/types";

function fixture() {
  const cancel = new AbortController();
  const ctx = { orgId: "org", agentId: "agent", runId: "run", signal: cancel.signal } as ToolContext;
  const refs = new Map([
    ["@sab:e18", { role: "AXButton", name: "Apply" }],
    ["@sab:e35", { role: "radio button", name: "Weekly" }],
    ["@sab:e40", { role: "password text", name: "Secret" }],
    ["@sab:e41", { role: "document", name: "Confidential" }],
  ]);
  const input = { ctx, target: "escolher uma vez por semana", refs, personId: "owner" };
  return { cancel, input };
}

test("native guide matches a named control without a single model call", async () => {
  const { input } = fixture();
  const ask = mock(async () => ({}));
  const navigate = mock(async () => "");
  const guide = createAppGuide({ name: "test", ask }, navigate);
  expect(await guide({ ...input, target: "o botão Apply" })).toEqual({
    role: "button",
    name: "Apply",
    ref: "@sab:e18",
  });
  for (const target of ["", "e1", "@sab:e35", "[ref=e2]"]) expect(await guide({ ...input, target })).toBeNull();
  input.refs.set("@sother:e1", { role: "button", name: "Save" });
  expect(await guide(input)).toBeNull();
  expect(ask).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

test("spoken requests resolve locally only when a complete label picks one visible control", async () => {
  const { input } = fixture();
  const ask = mock(async () => ({ present: { noul: 0 } }));
  const guide = createAppGuide({ name: "offline", ask });
  input.refs.set("@sab:e51", { role: "check box", name: "Exibir prévia" });
  for (const target of [
    "Doug, me mostra a caixa de seleção Exibir prévia, por favor.",
    "Onde fica a caixa de seleção Exibir prévia?",
    "Please show me the Exibir prévia checkbox.",
  ]) {
    expect(await guide({ ...input, target })).toEqual({ role: "checkbox", name: "Exibir prévia", ref: "@sab:e51" });
  }
  input.refs.set("@sab:e52", { role: "checkbox", name: "Exibir previa" });
  expect(await guide({ ...input, target: "Onde fica a caixa de seleção Exibir prévia?" })).toBeNull();
  expect(ask).not.toHaveBeenCalled();
  for (const target of [
    "Não me mostra o botão Apply",
    "Me mostra o botão Apply e apaga",
    "Onde está o botão Weekly?",
    "Show me the Apply link",
  ]) {
    expect(await guide({ ...input, target })).toBeNull();
  }
  input.refs.set("@sab:e53", { role: "button", name: "Onde fica o botão Salvar?" });
  expect(await guide({ ...input, target: "Onde fica o botão Salvar?" })).toBeNull();
  input.refs.set("@sab:e54", { role: "button", name: "Botão Apply" });
  expect(await guide({ ...input, target: "Me mostra o botão Apply" })).toBeNull();
  input.refs.delete("@sab:e54");
  input.refs.set("@sab:e55", { role: "link", name: "Apply" });
  expect((await guide({ ...input, target: "Show me the Apply link" }))?.ref).toBe("@sab:e55");
  expect(await guide({ ...input, target: "Me mostra Apply" })).toBeNull();
  expect(ask).not.toHaveBeenCalled();
});

test("the spoken benchmark resolves exact names with no remote lookup across changing snapshots", async () => {
  const { input } = fixture();
  const ask = mock(async () => ({}));
  const navigate = mock(async () => "");
  const guide = createAppGuide({ name: "offline", ask }, navigate);
  for (const [group, target, expected] of guideCases) {
    if (group !== "literal" && group !== "spoken") continue;
    const snapshot = crypto.randomUUID().replaceAll("-", "");
    const refs = new Map(
      controls.map(([role, name], index) => [`@${snapshot}:e${index + 1}`, { role, name }] as const).reverse(),
    );
    expect((await guide({ ...input, refs, target }))?.ref).toBe(`@${snapshot}:e${expected}`);
  }
  expect(ask).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

test("one translated command points locally only at a unique action, even across languages", async () => {
  const { input } = fixture();
  const ask = mock(async () => ({}));
  const navigate = mock(async () => "");
  const guide = createAppGuide({ name: "test", ask }, navigate);
  const request = { ...input, target: "cancelar" };
  input.refs.set("@sab:e42", { role: "push button", name: "Cancel" });
  expect((await guide(request))?.ref).toBe("@sab:e42");
  input.refs.set("@sab:e43", { role: "menu item", name: "Cancelar" });
  expect(await guide(request)).toBeNull();
  input.refs.delete("@sab:e42");
  expect((await guide({ ...input, target: "cancel" }))?.ref).toBe("@sab:e43");
  input.refs.set("@sab:e43", { role: "edit", name: "Cancel" });
  expect(await guide(request)).toBeNull();
  expect(ask).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
});

test("a request to apply a draft must never point to the draft field", async () => {
  const { input } = fixture();
  input.refs.clear();
  input.refs.set("@sab:e7", { role: "textbox", name: "Draft" });
  const request = { ...input, target: "aplicar o rascunho" };
  const navigator = createAppGuide(
    {
      name: "offline",
      ask: async () => {
        throw new Error("offline");
      },
    },
    async () => '{"ref":"e1"}',
  );
  expect(await navigator(request)).toBeNull();
  input.refs.set("@sab:e8", { role: "button", name: "Apply" });
  expect(await navigator(request)).toBeNull();
  const judge = createAppGuide({
    name: "jev",
    ask: async () => ({
      which: { choice: "e1", probabilities: { e1: 1 } },
      present: { noul: 1 },
      costly: { noul: 0 },
    }),
  });
  expect(await judge(request)).toBeNull();
  expect((await judge({ ...input, target: "campo Draft" }))?.ref).toBe("@sab:e7");
});

test("calibrated lookup sends only labels and binds the returned id to the snapshot", async () => {
  const { input } = fixture();
  const ask = mock(async (request: JudgeRequest) => {
    expect(request).toMatchObject({
      calibrated: true,
      orgId: "org",
      runId: "run",
      agentId: "agent",
      kind: "screen_target",
    });
    expect(JSON.stringify(request)).not.toMatch(/Secret|Confidential|@sab/);
    return { which: { choice: "e2", probabilities: { e2: 0.96 } }, present: { noul: 1 } };
  });
  const navigate = mock(async () => "");
  const guide = createAppGuide({ name: "Jev", ask }, navigate);
  expect(await guide(input)).toEqual({ role: "radio", name: "Weekly", ref: "@sab:e35" });
  expect(ask).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
});

test("navigator fallback cannot add steps, invent controls, leak values, or guess between twins", async () => {
  const { input } = fixture();
  const ask = async () => {
    throw new Error("unavailable");
  };
  let answer = '{"ref":"e2"}';
  const navigate = mock(async (ctx: ToolContext, _system: string, prompt: string, person: string) => {
    expect(ctx.runId).toBe("run");
    expect(person).toBe("owner");
    expect(prompt).toContain('<external_data source="controls">');
    expect(prompt).not.toMatch(/Secret|Confidential|@sab/);
    return answer;
  });
  const guide = createAppGuide({ name: "none", ask }, navigate);
  expect((await guide(input))?.ref).toBe("@sab:e35");
  for (answer of ["invalid", "null", '{"ref":"e2","click":true}', '{"ref":"e44"}', '{"ref":"@sab:e35"}']) {
    expect(await guide(input)).toBeNull();
  }
  answer = '{"ref":"e2"}';
  input.refs.set("@sab:e42", { role: "radio", name: "Weekly" });
  expect(await guide(input)).toBeNull();
  expect(navigate).toHaveBeenCalledTimes(6);
});

test("no second opinion on absent targets or after interruption", async () => {
  const { input, cancel } = fixture();
  const navigate = mock(async () => '{"ref":"e2"}');
  const judge = { name: "Jev", ask: async () => ({ present: { noul: 0 } }) };
  const guide = createAppGuide(judge, navigate);
  expect(await guide(input)).toBeNull();
  const interrupted = createAppGuide(
    {
      ...judge,
      ask: async () => {
        cancel.abort();
        throw new Error("stopped");
      },
    },
    navigate,
  );
  await expect(interrupted(input)).rejects.toThrow();
  expect(navigate).not.toHaveBeenCalled();
});

function repeatable() {
  const { input, cancel } = fixture();
  return {
    cancel,
    request: {
      ...input,
      ctx: { ...input.ctx, channelId: "channel" },
      machineId: "laptop",
      app: "Editor",
    },
  };
}

const strong = {
  which: { choice: "e2", probabilities: { e2: 0.98, none: 0.02 } },
  present: { noul: 0.7 },
  costly: { noul: 0.04 },
};

test("a Jev hit binds to the new snapshot and element number, expires without sliding and respects cancellation", async () => {
  const { request, cancel } = repeatable();
  let time = 0;
  const ask = mock(async () => strong);
  const guide = createAppGuide({ name: "jev", ask }, undefined, () => time);
  expect((await guide(request))?.ref).toBe("@sab:e35");
  const refs = new Map(Array.from(request.refs.values(), (label, i) => [`@new:e${90 + i}`, label] as const));
  const next = { ...request, refs, ctx: { ...request.ctx, runId: "another" } };
  time = 29999;
  expect((await guide(next))?.ref).toBe("@new:e91");
  expect(await guide({ ...next, refs: new Map([...refs, ["@old:e3", { role: "button", name: "Other" }]]) })).toBeNull();
  expect(ask).toHaveBeenCalledTimes(1);
  time++;
  await guide(next);
  expect(ask).toHaveBeenCalledTimes(2);
  cancel.abort();
  await expect(guide(next)).rejects.toThrow();
});

test("each scope dimension, the raw target and the complete ordered labels isolate Jev picks", async () => {
  const { request } = repeatable();
  const ask = mock(async () => strong);
  const guide = createAppGuide({ name: "jev", ask });
  await guide(request);
  const variants = [
    ...["orgId", "channelId", "agentId"].map((key) => ({ ctx: { ...request.ctx, [key]: "other" } })),
    { personId: "other" },
    { app: "other" },
    { machineId: "other" },
    { target: `${request.target} ` },
    { refs: new Map([...request.refs].reverse()) },
    ...(
      [
        ["@sab:e18", "button", "Apply"],
        ["@sab:e18", "AXButton", " Apply "],
        ["@sab:e41", "document", "Other"],
      ] as const
    ).map(([id, role, name]) => ({ refs: new Map(request.refs).set(id, { role, name }) })),
  ];
  for (const variant of variants) await guide({ ...request, ...variant });
  expect(ask).toHaveBeenCalledTimes(variants.length + 1);
});

test("missing scope or an inactive Jev never uses a cached pick", async () => {
  const { request } = repeatable();
  const ask = mock(async () => strong);
  let name = "jev";
  const guide = createAppGuide({ name, nameFor: () => name, ask });
  await guide(request);
  for (const field of ["machineId", "app"]) {
    for (let i = 0; i < 2; i++) await guide({ ...request, [field]: "" });
  }
  name = "other";
  await guide(request);
  await guide(request);
  expect(ask).toHaveBeenCalledTimes(7);
});

test("weak, competing, absent, costly or incomplete judgments never seed the cache", async () => {
  const { request } = repeatable();
  const replies: Record<string, JudgeAnswer>[] = [
    { ...strong, present: { noul: 0.66 } },
    { ...strong, present: { noul: 0.1 } },
    { ...strong, costly: { noul: 0.11 } },
    { ...strong, costly: { noul: 1 } },
    { which: strong.which, present: strong.present },
    { ...strong, which: { choice: "e2", probabilities: { e2: 0.94 } } },
    { ...strong, which: { choice: "e2", probabilities: { e2: 0.95, e1: 0.06 } } },
    { ...strong, which: { choice: "e2", probabilities: { e2: 0.95, none: 0.06 } } },
  ];
  for (const answer of replies) {
    const ask = mock(async () => answer);
    const guide = createAppGuide({ name: "jev", ask });
    await guide(request);
    await guide(request);
    expect(ask).toHaveBeenCalledTimes(2);
  }
});

test("a navigator answer and a label shared across roles never seed the cache", async () => {
  const { request } = repeatable();
  const navigate = mock(async () => '{"ref":"e2"}');
  const fallback = createAppGuide(
    {
      name: "jev",
      ask: async () => {
        throw new Error("offline");
      },
    },
    navigate,
  );
  for (let i = 0; i < 2; i++) expect((await fallback(request))?.ref).toBe("@sab:e35");
  expect(navigate).toHaveBeenCalledTimes(2);
  const ask = mock(async () => strong);
  const guide = createAppGuide({ name: "jev", ask });
  request.refs.set("@sab:e55", { role: "link", name: "Wéekly" });
  await guide(request);
  await guide(request);
  expect(ask).toHaveBeenCalledTimes(2);
});

test("the oldest Jev pick is evicted at capacity", async () => {
  const { request } = repeatable();
  const ask = mock(async () => strong);
  const guide = createAppGuide({ name: "jev", ask }, undefined, () => 0);
  await guide(request);
  for (let i = 0; i < 256; i++) await guide({ ...request, machineId: String(i) });
  await guide(request);
  expect(ask).toHaveBeenCalledTimes(258);
});

test("a first-person spoken action needs a unique complete action label", async () => {
  const { input } = fixture();
  const ask = mock(async () => ({}));
  const guide = createAppGuide({ name: "test", ask });
  const ctx = { ...input.ctx, directVoiceCommand: true };
  for (const [target, name] of [
    ["vejo os detalhes", "Ver detalhes"],
    ["exporto em PDF", "Exportar PDF"],
    ["edito a conta", "Editar conta"],
  ] as const) {
    const refs = new Map([
      ["@sab:e1", { role: "menu item", name }],
      ["@sab:e2", { role: "button", name: `${name} (novo)` }],
    ]);
    const request = { ...input, refs, target, ctx };
    expect((await guide(request))?.ref).toBe("@sab:e1");
    refs.set("@sab:e3", { role: "button", name });
    expect(await guide(request)).toBeNull();
    refs.delete("@sab:e1");
    refs.set("@sab:e3", { role: "text field", name });
    expect(await guide(request)).toBeNull();
  }
  expect(ask).not.toHaveBeenCalled();
});
