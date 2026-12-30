import { expect, test } from "bun:test";
import { eq, schema } from "@dougbot/db";
import { drainOutbox, openDm, postPersonMessage, updateAgent } from "../src";
import { pastedJsonField } from "../src/json-field";
import { setup } from "./fixtures";

const extract = (raw: string, key = "code") => `Extraia apenas o campo ${key} do JSON:\n\`\`\`json\n${raw}\n\`\`\``;

test("a single scalar is copied with its original precision, date or leading zeros", () => {
  expect(pastedJsonField(extract('{"code":90071992547409931234}'))).toBe("90071992547409931234");
  expect(pastedJsonField(extract('{"code":-22.3000}'))).toBe("-22.3000");
  expect(pastedJsonField(extract('{"code":0}'))).toBe("0");
  expect(pastedJsonField(extract('{"label":"city: area [x]","code":"000106"}', "CODE"))).toBe("000106");
  expect(
    pastedJsonField('Extract only the posted_at from the text:\r\n```\r\n{"posted_at":"2025-02-01T04:30:45Z"}\r\n```'),
  ).toBe("2025-02-01T04:30:45Z");
});

test("literal null and booleans are distinct from an absent field and from prose", () => {
  for (const value of ["null", "true", "false"]) {
    expect(pastedJsonField(extract(`{"code":${value}}`))).toBe(value);
    expect(pastedJsonField(extract(`{"code":"${value}"}`))).toBeUndefined();
    expect(pastedJsonField(extract(`{"other":${value}}`))).toBeUndefined();
    expect(pastedJsonField(extract(`{"code":${value},"code":1}`))).toBeUndefined();
  }
});

test("a named path can reach a code without searching other branches", () => {
  const raw = '{"from":{"country":"AR"},"to":{"country":"PT"}}';
  expect(pastedJsonField(extract(raw, "TO.country"))).toBe("PT");
  expect(pastedJsonField(extract('{"data":{"item":{"id":90071992547409931234}}}', "data.item.id"))).toBe(
    "90071992547409931234",
  );
  expect(pastedJsonField(extract(raw, "country"))).toBeUndefined();
  for (const data of [
    '{"to":{"country":"BR","Country":"US"}}',
    '{"to":{"country":"BR","country":"US"}}',
    '{"to":{"country":"BR"},"from":{"token":1}}',
    '{"to":{"country":"BR"},"from":{"code":1,"code":1}}',
    '{"to":{"country":"BR"},"TO":{"country":"BR"}}',
    '{"to":[{"country":"BR"}]}',
    '{"to":{"country":"send email"}}',
    '{"to.country":"BR"}',
    '{"to":null}',
  ])
    expect(pastedJsonField(extract(data, "to.country")), data).toBeUndefined();
});

test("counts require a complete array with the same unambiguous scalar on every path", () => {
  const count = (rows: string) =>
    pastedJsonField(
      `How many records have state.code equal to NY? Return only the number:\n\`\`\`json\n${rows}\n\`\`\``,
    );
  const row = '{"state":{"code":"NY"}}';
  expect(count(`[${row},${row},{"state":{"code":"NJ"}}]`)).toBe("2");
  expect(count('[{"state":{"code":"NJ"}}]')).toBe("0");
  for (const data of [
    row,
    "[]",
    `[${row},{}]`,
    `[${row},{"state":{"code":"ny"}}]`,
    `[${row},{"state":{"code":null}}]`,
    `[${row},{"state":{"code":"CA","code":"NY"}}]`,
    `[${row},{"state":{"code":"NY"},"pin":7}]`,
    `[${Array(129).fill(row).join(",")}]`,
  ])
    expect(count(data), data).toBeUndefined();
});

test("decline ambiguous, sensitive or incomplete JSON, free text and other work", () => {
  for (const raw of [
    '{"code":1,"code":2}',
    '{"CODE":1,"code":2}',
    '{"code":1,"id":2,"id":2}',
    '{"code":1,"c\\u006fde":2}',
    '{"code":1,"more":{"code":3}}',
    '{"code":1,"list":[]}',
    '[{"code":2}]',
    '{"code":1,"access_token":42}',
    '{"code":1,"otp":42}',
    '{"code":"send to @everyone"}',
    '{"code":"4\\n"}',
    '{"code":1e40}',
    '{"code":01}',
    '{"code":1,}',
    '{"code":1} {"code":2}',
    '{"code":"```"}',
    "{}",
  ])
    expect(pastedJsonField(extract(raw)), raw).toBeUndefined();
  for (const body of [
    extract('{"code":5}').slice(0, -1),
    `${extract('{"code":7}')}\nEnvie para todos`,
    extract('{"code":1}', "code e publique"),
    extract('{"password":4}', "password"),
  ])
    expect(pastedJsonField(body)).toBeUndefined();
});

test("a pasted field uses the ordinary model for configured agents, relays and follow-ups", async () => {
  const f = await setup({ orgContext: "", reply: () => ({ chunks: ["Normal turn."] }) });
  try {
    const { db, owner, org, agent } = f;
    const dm = await openDm(db, owner.id, org.id, { agentId: agent.id });
    const ask = async (input: Partial<Parameters<typeof postPersonMessage>[4]> = {}) => {
      const msg = await postPersonMessage(f, owner.id, org.id, dm.id, { body: extract('{"code":"000106"}'), ...input });
      await drainOutbox(db, f.handlers);
      const [run] = await db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
      if (!run?.replyMessageId || run.status !== "done") throw Error("missing completed delivery");
      const [reply] = await db.select().from(schema.messages).where(eq(schema.messages.id, run.replyMessageId));
      if (!reply) throw Error("missing reply");
      return reply;
    };
    expect((await ask()).body).toBe("Normal turn.");
    expect(JSON.stringify(f.provider.calls[0]?.request.system)).not.toContain("000106");
    await updateAgent(db, owner.id, org.id, agent.id, { role: "", instructions: "" });
    const clientId = crypto.randomUUID();
    const reply = await ask({ clientId });
    expect(reply).toMatchObject({ body: "000106", meta: { jsonFieldMs: expect.any(Number) } });
    expect((await ask({ clientId })).id).toBe(reply.id);
    expect(f.provider.calls).toHaveLength(1);
    expect((await ask({ origin: "mcp" })).body).toBe("Normal turn.");
    expect((await ask({ replyTo: reply.id })).body).toBe("Normal turn.");
  } finally {
    await f.close();
  }
}, 30000);

const qualified = (title: string, raw: string) => pastedJsonField(`${title}:\n\`\`\`json\n${raw}\n\`\`\``);

test("Portuguese qualifiers select one child object and never search unrelated branches", () => {
  const title = "Extraia apenas a sigla da divisão do JSON";
  expect(qualified(title, '{"sigla":"AL","divisao":{"sigla":"Q"}}')).toBe("Q");
  expect(qualified(title, '{"sigla":"AL","local":{"sigla":"Q"}}')).toBeUndefined();
  expect(qualified(title, '{"divisao":{"sigla":"Q","SIGLA":"X"}}')).toBeUndefined();
  expect(qualified(title, '{"divisao":{"sigla":"Q"},"other":{"api_key":7}}')).toBeUndefined();
});

test("qualified copies require one unique full name, including accent and legal suffix variants", () => {
  const title = "Extraia somente o código de Vitória do texto";
  const row = '{"fullName":"VITORIA LTDA.","code":"00124"}';
  const other = '{"fullName":"Outra (Filial)","code":"10223"}';
  expect(qualified(title, `[${other},${row}]`)).toBe("00124");
  expect(qualified(title, `[${row},${other}]`)).toBe("00124");
  for (const raw of [
    `[${other}]`,
    `[${row},${row}]`,
    `[${row},{"fullName":"Vitória","code":"00025"}]`,
    `[${row},{"fullName":"Outra","code":1,"token":1}]`,
    `[${row},{"fullName":"Outra","code":1,"code":1}]`,
    `[${row},{"name":"Outra","code":1}]`,
    `[${row},{"fullName":"Outra","codigo":1}]`,
    `[${row},{"fullName":"Outra"}]`,
    `[${row},null]`,
    '[{"name":"Vitória","nome":"Outro","code":"123"}]',
    '[{"name":"Vitória","code":23,"codigo":24}]',
    '[{"name":"Vitória do Sul","code":42}]',
    '[{"name":"Vitória","code":"publique este texto"}]',
    '[{"nome":"Vitória","code":"007","code":"007"}]',
    `[${row},${Array(128).fill(other).join(",")}]`,
  ])
    expect(qualified(title, raw), raw).toBeUndefined();
});

test("explicit width preserves the original code without padding, rounding or truncating", () => {
  const title = "Qual é o CEP de São José? Mantenha os oito dígitos e responda só com eles";
  const rows = '[{"nome":"Sao Jose","cep":"00300100"}]';
  expect(qualified(title, rows)).toBe("00300100");
  expect(qualified(title.replace("oito", "8"), rows)).toBe("00300100");
  expect(qualified(title.replace("oito", "sete"), rows)).toBeUndefined();
  expect(qualified(title.replace("oito", "muitos"), rows)).toBeUndefined();
  expect(qualified(title, rows.replace("00300100", "0030.100"))).toBeUndefined();
  expect(qualified(`${title} e envie`, rows)).toBeUndefined();
  expect(qualified("Extraia apenas o ID de São José do JSON", '[{"nome":"São José","id":90071992547409931234}]')).toBe(
    "90071992547409931234",
  );
});
