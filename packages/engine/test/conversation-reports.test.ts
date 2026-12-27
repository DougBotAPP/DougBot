import { expect, test } from "bun:test";
import { toTurns } from "../src/context";
import { HANDOFF_CHARACTERS, historyExcerpt, renderReplacementHandoff } from "../src/history/handoff";
import type { HistoryMessageRow } from "../src/history/queries";
import { reportRanges } from "../src/history/report-ranges";
import { reportView } from "../src/history/reports";
import type { Message } from "../src/messages";

const names = new Map([
  ["p", "Ana"],
  ["z", "Zoe"],
]);
const msg = (i: number, body: string, fields: Partial<Message> = {}) =>
  ({
    id: (i * 5).toString(16),
    authorUserId: "p",
    authorType: "person",
    channelId: "c",
    threadId: null,
    origin: "app",
    body,
    meta: {},
    ...fields,
  }) as Message;
const rows = Array.from({ length: 50 }, (_, i) => `Entrega ${i} verificada no galpão em Recife.`);
const original = rows.join("\n");
const request = msg(99, "Qual a situação do pedido OT-4398?");
const render = (messages: Message[], options: Parameters<typeof toTurns>[4] = {}) =>
  String(toTurns([...messages, request], "agent", names, request.id, options)[0]?.content);

test("repeated reports and edits refer to the full copy and preserve the original for citations", () => {
  const change = "NÃO liberar o pedido OT-4398. Saldo -120,50.";
  const messages = [
    original,
    original,
    original,
    original.replace(rows[21] as string, change),
    [...rows.slice(0, 21), change, ...rows.slice(21)].join("\n"),
    rows.filter((_, i) => i !== 21).join("\n"),
  ].map((s, i) => msg(i, s));
  const read = new Map();
  const text = render(messages, { onRead: (m, s) => read.set(m.id, s) });
  expect(text.length).toBeLessThan(original.length * 1.6);
  expect(text).toContain(original);
  expect(text).toContain("[Same text as the full message 2 messages above.]");
  expect(text).toContain("the full message 3 messages above starting at line 22");
  expect(text).toContain(`- ${rows[21]}\n+ ${change}`);
  expect(text).toContain(`unchanged.]\n+ ${change}\n\n`);
  expect(text).toContain(`unchanged.]\n- ${rows[21]}\n\n(current message) [Ana]: ${request.body}`);
  expect([...read.values()]).toEqual([...messages, request].map((m) => m.body));
  expect(messages[0]?.body).toBe(original);
});

test("current text and messages with no known trigger stay literal", () => {
  const messages = [msg(0, original), msg(1, original)];
  for (const id of [messages[1]?.id, undefined, "missing"]) {
    const text = String(toTurns(messages, "agent", names, id)[0]?.content);
    expect(text.split(original)).toHaveLength(3);
  }
});

test("separate corrections, insertions and deletions reconstruct each revision from the same full report", () => {
  const compare = reportView();
  const base = ["Relatório v0", ...rows, "Fim"];
  const full = base.join("\n");
  expect(compare(msg(1, full), true)).toEqual(full);
  for (let i = 1; i < 32; i++) {
    const changed = [...base];
    changed[0] = `Relatório v${i}`;
    changed.splice(i, i % 3, "OT-4398 🟢", "[Line 8]", "- Status", "  ", "+ Saldo -120,50");
    changed.splice(40, 1);
    changed.push("Fim");
    const patch = compare(msg(i + 1, changed.join("\n")), true);
    expect(patch).toStartWith(
      `[Changes from ${i === 1 ? "the previous message" : `the full message ${i} messages above`}`,
    );
    const restored: string[] = [];
    let at = 0;
    for (const line of patch.split("\n").slice(1)) {
      const start = /^\[Line (\d+)\]$/.exec(line);
      if (start) {
        const index = Number(start[1]) - 1;
        expect(index).toBeGreaterThanOrEqual(at);
        restored.push(...base.slice(at, index));
        at = index;
      } else if (line.startsWith("- ")) {
        expect(base[at++]).toBe(line.slice(2));
      } else {
        expect(line).toStartWith("+ ");
        restored.push(line.slice(2));
      }
    }
    expect([...restored, ...base.slice(at)]).toEqual(changed);
  }
  const unrelated = rows.map((s, i) => (i % 2 ? s : s.replace("Recife", "Salvador"))).join("\n");
  expect(compare(msg(40, unrelated), true)).toEqual(unrelated);
});

test("a report never refers across authors, channels, threads, metadata, relays, blocks or interruptions", () => {
  for (const fields of [
    { authorUserId: "z" },
    { channelId: "other" },
    { threadId: "thread" },
    { meta: { readOutside: true } },
    { meta: { via: "bridge" } },
    { meta: { files: [{ name: "a" }] } },
    { origin: "mcp" },
    { origin: "surface" },
    { origin: null },
  ] as Partial<Message>[]) {
    expect(render([msg(1, original), msg(2, original, fields), msg(3, original)])).not.toContain("Same text as");
  }
  expect(render([msg(1, original), msg(2, "Pare"), msg(3, original)])).not.toContain("Same text as");
  const block = msg(2, original);
  expect(render([msg(1, original), block, msg(3, original)], { blocks: new Map([[block.id, "state"]]) })).not.toContain(
    "Same text as",
  );
});

const later = Array.from({ length: 14 }, (_, i) => msg(60 + i, "Acompanhar."));
const archive = (messages: Message[]) => render([...messages, ...later], { cutOld: true });
test("an old report keeps its id, opening and the latest exact case correction", () => {
  const first = msg(1, `OT-4398 cais A.\n${original}\nOT-4398 corrigido para o cais B.\n${original}\nOT-43980 cais C.`);
  const text = archive([first]);
  expect(text).toContain("OT-4398 cais A.");
  expect(text).toContain(`expand ${first.id} reopens it`);
  expect(text).toContain("corrigido para o cais B.");
  expect(text).toContain(`Matching passage from Ana, earlier message ${first.id}`);
  const unrelated = msg(99, "E o OT-1234?");
  const other = String(
    toTurns([first, ...later, unrelated], "agent", names, unrelated.id, { cutOld: true })[0]?.content,
  );
  expect(text.split("[Matching passage")[0]).toBe(other.split("(current message)")[0]);
  expect(text).toEndWith(`(current message) [Ana]: ${request.body}`);
  expect(text).not.toContain("cais C.");
  expect(archive([msg(2, `${original}\nOT-43980 cais C.`)])).not.toContain("[Matching passage");
  const atCut = msg(3, `${"x".repeat(591)} OT-4398 cais azul.\n${original}`);
  expect(archive([atCut])).toContain("OT-4398 cais azul.");
  const many = archive(Array.from({ length: 6 }, (_, i) => msg(i, `${original}\nOT-4398 no cais ${i}.`)));
  expect(many.match(/Matching passage/g)).toHaveLength(3);
  expect(many).toContain("no cais 5.");
  expect(many).not.toContain("no cais 2.");
});

test("a comparison keeps each case's latest eligible update before filling spare slots in source order", () => {
  const ask = msg(99, "Compare Agencia7, Galpão-722 e OT-4398.");
  const update = (i: number, line: string, fields?: Partial<Message>) => msg(i, `${original}\n${line}`, fields);
  const a = update(1, `${"Agência7".normalize("NFD")} portão cinza.`, { authorUserId: "z" });
  const b = update(3, "Galpão-722 no Recife.");
  const last = update(8, "OT-4398 entrega confirmada.");
  const reports = [
    a,
    update(2, "Galpão-722 mudou de endereço."),
    b,
    update(4, "Agência7 portão azul.", { meta: { readOutside: true } }),
    update(5, "Agência70 portão errado."),
    update(6, "OT-4398 entrega adiada."),
    update(7, "OT-4398 entrega pendente."),
    last,
  ];
  const text = String(toTurns([...reports, ...later, ask], "agent", names, ask.id, { cutOld: true })[0]?.content);
  expect(text.match(/Matching passage/g)).toHaveLength(3);
  expect(text).toContain(`Matching passage from Zoe, earlier message ${a.id}`);
  expect(text).toContain("portão cinza.");
  expect(text).toContain("Galpão-722 no Recife.");
  expect(text).toContain("OT-4398 entrega confirmada.");
  expect(text).not.toMatch(/portão azul|portão errado|entrega pendente|entrega adiada|mudou de endereço/);
  expect(text.indexOf("portão cinza.")).toBeLessThan(text.indexOf("no Recife."));
  expect(text.indexOf("no Recife.")).toBeLessThan(text.indexOf("entrega confirmada."));
});

test("an excerpt cannot supply a missing full report or reveal outside text or credentials", () => {
  const body = `${original}\nPedido OT-4398 no cais vermelho.`;
  for (const fields of [
    { origin: "whatsapp" },
    { meta: { readOutside: true } },
    { body: `${body} senha=amostra123` },
    { body: `${body} refresh_token="exemplo-sintetico"` },
  ] as Partial<Message>[])
    expect(archive([msg(1, body, fields)])).not.toContain("vermelho");
  const all = render([...later, msg(1, body), msg(2, body), ...later.slice(0, 6)], { cutOld: true });
  expect(all).toContain(body);
  expect(all).not.toContain("Same text as");
});

test("a replacement session references only complete reports and keeps each id, including on retries", () => {
  const row = (n: number, body: string): HistoryMessageRow => ({
    ...msg(n, body),
    createdAt: new Date(n),
    author: "user",
    authorName: "Ana",
    attachments: [],
  });
  const packet = (recent: HistoryMessageRow[], triggerMessageId = request.id) =>
    renderReplacementHandoff({ recent, latest: recent.slice(0, 1), hasOlder: false, resetSessionId: null }, new Map(), {
      triggerMessageId,
      question: request.body,
    })?.text ?? "";
  const first = row(1, original);
  const second = row(2, original);
  const third = row(3, `${original}\nAdiado o pedido OT-4398.`);
  const text = packet([third, second, first]);
  expect(text).toContain("Same text as");
  expect(text).toContain("+ Adiado o pedido OT-4398.");
  for (const item of [first, second, third]) expect(text).toContain(`[messageId: ${item.id}]`);
  expect(packet([second, first], second.id)).not.toContain("Same text as");
  expect(packet([second, { ...first, origin: "portal" }])).not.toContain("Same text as");
  const huge = `INÍCIO ${original.repeat(10)} pedido OT-4398 adiado para sábado ${original.repeat(10)} FIM`;
  const clipped = packet([row(2, huge), row(1, huge)]);
  expect(clipped.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
  for (const words of ["INÍCIO", "FIM", "OT-4398 adiado para sábado", "history_read"]) expect(clipped).toContain(words);
  expect(clipped).not.toContain("Same text as");
  expect(packet([{ ...row(2, huge), origin: "whatsapp" }])).not.toContain("adiado para sábado");
});

test("inserting a match keeps the other side of a comparison even when it would fall off either end", () => {
  const left = "OT-4398 portão cinza.";
  const right = "OT-6317 portão azul.";
  const question = "Compare os portões de OT-4398 e OT-6317.";
  const gap = "Dados detalhados do depósito. ".repeat(600);
  for (const limit of [600, 800, 2500, 8000]) {
    for (const offset of [-210, -160, -100, -60, -35, -10, 0, 40]) {
      const edge = gap.slice(0, limit / 2 + offset);
      for (const report of [`${edge} ${left} ${gap} ${right} ${gap}`, `${gap} ${right} ${gap} ${left} ${edge}`]) {
        const excerpt = historyExcerpt(report, limit, question);
        expect(excerpt.length).toBeLessThanOrEqual(limit);
        expect(excerpt).toContain(left);
        expect(excerpt).toContain(right);
      }
    }
    const visible = `${left} ${gap} ${right}`;
    expect(historyExcerpt(visible, limit, question)).toBe(historyExcerpt(visible, limit));
  }
});

test("an older 600-character excerpt keeps the exact reference with its source, never an outside or masked passage", () => {
  const row = (n: number, body: string): HistoryMessageRow => ({
    ...msg(n, body),
    createdAt: new Date(n),
    author: "user",
    authorName: "Ana",
    attachments: [],
  });
  const target = row(1, `OT-43980 errado\n${original}\nOT-4398 adiado para sábado\n${original}\nFim do relatório`);
  const last = row(3, "Inventário detalhado.\n".repeat(530));
  const old = (fields: Partial<HistoryMessageRow> = {}) => {
    const recent = [last, row(2, "Recebimentos.\n".repeat(1040)), { ...target, ...fields }];
    const packet = renderReplacementHandoff(
      { recent, latest: [last], hasOlder: false, resetSessionId: null },
      new Map(),
      { triggerMessageId: request.id, question: request.body },
    );
    expect(packet?.stats.older).toBe(1);
    expect(packet?.text.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
    return packet?.text.split("--- older excerpts ---")[1]?.split("--- captured work steps ---")[0]?.trim();
  };
  const selected = old();
  expect(selected?.length).toBeLessThanOrEqual(600);
  for (const key of [
    `[messageId: ${target.id}]`,
    "user (Ana)",
    "[Matching passage]",
    "adiado para sábado",
    "Fim do relatório",
  ])
    expect(selected).toContain(key);
  expect(old({ origin: "mcp" })).not.toContain("adiado para sábado");
  expect(old({ meta: { readOutside: true } })).not.toContain("adiado para sábado");
  expect(old({ body: target.body.replace("OT-4398 adiado", "OT-43981 adiado") })).not.toContain("adiado para sábado");
  expect(old({ body: `${target.body}\nsenha=exemplo123` })).not.toContain("adiado para sábado");
});

test("numbered and repeated stretches keep the requested rows, each gap, and all corrections", () => {
  const number = (i: number) => String(i).padStart(4, "0");
  const line = (i: number) => `  Inventário 🧾 OT-${number(i)} em Recife, saldo 324, pago.  `;
  const report = [
    "Série por pedido",
    ...Array.from({ length: 200 }, (_, i) => line(4300 + i)),
    ...Array.from({ length: 50 }, () => "Conferência em andamento."),
    "Fim.",
  ];
  report.splice(34, 1, line(4333).replace("324, pago", "239, pendente"));
  report.splice(105, 1);
  report.splice(140, 0, "Correção para OT-4398. Saldo 022.");
  report.splice(report.indexOf(line(4470)), 1, line(4470).trim());
  const source = msg(1, report.join("\n"));
  const seen = new Map<string, string>();
  const prompt = render([source], { readReports: true, onRead: (m, text) => seen.set(m.id, text) });
  expect(seen.get(source.id)).toBe(source.body);
  expect(prompt.length).toBeLessThan(source.body.length / 3);
  for (const key of [
    `[messageId: ${source.id}]`,
    "history_read",
    line(4398),
    line(4403),
    line(4405),
    "239, pendente",
    "Saldo 022.",
    "occurs 50 times",
    line(4470).trim(),
  ])
    expect(prompt).toContain(key);
  expect(prompt).not.toContain(line(4309));
  expect(prompt).not.toContain(line(4404));
  expect(prompt).not.toContain(line(4470));
  const later = msg(2, source.body.replace("Saldo 022.", "Saldo 099."));
  const changes = render([source, later], { readReports: true });
  expect(changes).not.toContain("Changes from");
  expect(changes).toContain(`[messageId: ${later.id}]`);
  expect(changes).toContain("Saldo 022.");
  expect(changes).toContain("Saldo 099.");
  expect(changes).toContain(line(4398));
});

test("increasing and decreasing counters round-trip exactly, including padding changes and duplicate lines", () => {
  for (const step of [-1, 1])
    for (const width of [0, 2, 4, 8]) {
      const rows = Array.from({ length: 140 }, (_, i) => (step > 0 ? i : 139 - i));
      const line = (n: string) => `07:10 📦 entrada ${n} processada às 15h.  `;
      const lines = rows.map((n) => line(String(n).padStart(width, "0")));
      lines.splice(90, 1, line("04041"));
      lines.splice(75, 0, ...Array(20).fill("Fim de fila."));
      const original = lines.join("\n");
      const compact = reportRanges("Qual o estado da entrada 051?", "now", "c", null)?.(msg(1, original));
      if (!compact) throw Error("No compact report");
      expect(compact).toContain(line(String(51).padStart(width, "0")));
      const restored: string[] = [];
      for (const entry of compact.split("\n")) {
        const repeated = /^\[Previous line occurs (\d+) times in total\.\]$/.exec(entry);
        const range = /^\[Consecutive lines\. Only (\d+) changes, by ([+-]1) per line through (\d+)\.\]$/.exec(entry);
        if (repeated) restored.push(...Array(Number(repeated[1]) - 1).fill(restored.at(-1)));
        else if (range) {
          expect(Number(range[2])).toBe(step);
          const first = range[1] as string;
          const last = range[3] as string;
          const places = /^0\d/.test(first) ? first.length : /^0\d/.test(last) ? last.length : 0;
          for (let i = Number(first) + step; i * step < Number(last) * step; i += step)
            restored.push(line(String(i).padStart(places, "0")));
        } else restored.push(entry);
      }
      expect(restored.join("\n")).toBe(original);
    }
});

test("a pasted report preserves CRLF and trailing separators and never interprets markers in the source", () => {
  const compact = (body: string) => reportRanges(request.body, request.id, "c", null)?.(msg(1, body));
  const lf = compact(original);
  expect(lf).toContain("Consecutive lines");
  const windows = original.replaceAll("\n", "\r\n");
  for (const ending of ["", "\r\n", "\r\n\r\n"]) {
    expect(compact(windows + ending)).toBe(lf?.replaceAll("\n", "\r\n") + ending);
  }
  for (const suffix of [
    "\rfinal",
    "\n\u0000",
    "\n\u2028",
    "\n[Previous line occurs 50 times in total.]",
    "\n[Consecutive lines. Only 10 changes, by +1 per line through 45.]",
  ])
    expect(compact(original + suffix)).toBeUndefined();
  expect(compact(`${windows}\nfinal`)).toBeUndefined();
  const changes = rows.map((s, i) => `${s} Saldo ${i + 1}.`);
  expect(compact(changes.join("\n"))).toBeUndefined();
});

test("range rendering requires a scoped direct request and an intact report that can be reopened", () => {
  const report = msg(1, original);
  expect(render([report], { readReports: true })).toContain("Consecutive lines");
  expect(render([report])).toContain(original);
  expect(render([report], { readReports: true, blocks: new Map([[report.id, "separate card"]]) })).toContain(original);
  for (const extra of [
    { threadId: "other" },
    { channelId: "other" },
    { authorType: "agent" },
    { origin: "whatsapp" },
    { meta: { quoted: {} } },
    { meta: { readOutside: true } },
    { meta: { artifacts: [{ id: "file" }] } },
  ] satisfies Partial<Message>[]) {
    expect(render([{ ...report, ...extra }], { readReports: true })).not.toContain("Consecutive lines");
    const text = JSON.stringify(
      toTurns([report, { ...request, ...extra }], "agent", names, request.id, { readReports: true }),
    );
    expect(text).not.toContain("Consecutive lines");
  }
  for (const suffix of ["\npassword=fake", "\n\u202e", "\n<script>", "\n```", `\n${"X".repeat(100_000)}`]) {
    expect(render([msg(1, original + suffix)], { readReports: true })).not.toContain("Consecutive lines");
  }
  expect(reportRanges("Edite e publique todas as entradas.", "now", "c", null)).toBeUndefined();
  expect(reportRanges("Qual a entrada?", report.id, "c", null)?.(report)).toBeUndefined();
});

test("a replacement session budgets compact ranges first and preserves source ids and ordinary access checks", () => {
  const source: HistoryMessageRow = {
    ...msg(1, original),
    authorName: "Ana",
    author: "user",
    attachments: [],
    createdAt: new Date(1),
  };
  const later = { ...source, id: "later", createdAt: new Date(2), body: "Atenção, pedido OT-4398 cancelado." };
  const packet = (fields: Partial<HistoryMessageRow> = {}, read = true) => {
    const recent = [later, { ...source, ...fields }];
    return renderReplacementHandoff({ recent, latest: [later], hasOlder: false, resetSessionId: null }, new Map(), {
      searchable: true,
      triggerMessageId: request.id,
      question: request.body,
      readReports: read ? { channelId: "c", threadRootId: null } : undefined,
    })?.text;
  };
  const text = packet();
  expect(text).toContain("Consecutive lines");
  expect(text).toContain(`[messageId: ${source.id}]`);
  expect(text).toContain(later.body);
  expect(text?.length).toBeLessThan(HANDOFF_CHARACTERS);
  expect(packet({}, false)).toContain(original);
  for (const fields of [
    { attachments: [{ id: "file", name: "list", mimeType: "text/plain", size: 5 }] },
    { blockTitle: "card" },
    { origin: "portal" as const },
    { threadId: "other" },
  ])
    expect(packet(fields)).not.toContain("Consecutive lines");
  const sensitive = packet({ body: `${original}\npassword=sample123` });
  expect(sensitive).not.toContain("sample123");
  expect(sensitive).not.toContain("Consecutive lines");

  const prior = {
    ...source,
    body: [original, original, original, "OT-4398 no cais 12.", original, original, original].join("\n"),
  };
  const latest = { ...later, body: "A".repeat(8100) };
  const middle = { ...later, id: "middle", body: "B".repeat(17_500) };
  const older = renderReplacementHandoff(
    { recent: [latest, middle, prior], latest: [latest], hasOlder: false, resetSessionId: null },
    new Map(),
    {
      triggerMessageId: request.id,
      question: request.body,
      readReports: { channelId: "c", threadRootId: null },
    },
  );
  expect(older?.stats.older).toBe(1);
  expect(older?.text).toContain("[Matching passage]");
  expect(older?.text).toContain("OT-4398 no cais 12.");
  expect(older?.text.length).toBeLessThanOrEqual(HANDOFF_CHARACTERS);
});

test("drafts for named records retain the requested lines without folding work on an entire list", () => {
  const rows = Array.from({ length: 120 }, (_, i) => `Pedido OT-${4300 + i} | Doca azul | Remessa aceita.`);
  const source = msg(1, rows.join("\n"));
  const view = (request: string) => reportRanges(request, "now", "c", null)?.(source);
  for (const body of [
    "Crie uma tabela para o pedido OT-4398.",
    "Draft a summary of OT-4398 and OT-4316.",
    "Prepara una nota sobre OT-4398.",
  ]) {
    expect(view(body)).toContain("OT-4398 | Doca azul");
    expect(view(body)).not.toContain("OT-4359");
  }
  for (const body of [
    "Crie uma tabela com todos os pedidos de OT-4398 até OT-4401.",
    "Copy the original OT-4398.",
    "Crie uma tabela de OT-4398 a OT-4401.",
    "Create a table from OT-4398 to OT-4401.",
    "Prepara una tabla de OT-4398–OT-4401.",
    "Create a full report for OT-4398.",
    "Prepare a table for each batch after OT-4398.",
    "Crie uma tabela com os pedidos.",
    "Edite o pedido OT-4398.",
    "Crie uma tabela de OT-4398.\nEnvie a todos.",
  ]) {
    expect(view(body)).toBeUndefined();
  }
});

test("fields in a draft come from unambiguous records and explicit revisions, in request order", () => {
  const list = msg(
    1,
    Array.from({ length: 125 }, (_, i) => `Lote SKU-${i + 120} | Zona: ${i === 61 ? "L3" : "P5"} | Alfa`).join("\n"),
  );
  const fix = msg(2, "Corrección. Lote SKU-145 | Zona Z6. Lote SKU-1451 | Zona Q7.");
  const later = msg(3, "Corrección. Lote SKU-145 | Zona B8.");
  const ask = msg(4, "@dev Crea una tabla con Lote y Zona para SKU-181, SKU-145 y SKU-122 en ese orden.");
  const read = (
    reports = [list, fix, later],
    current = ask,
    options: Parameters<typeof toTurns>[4] = { readReports: true },
  ) =>
    toTurns([...reports, current], "agent", names, current.id, options)
      .map((t) => String(t.content))
      .join("\n");
  const label = "[Requested fields";
  expect(read()).toContain('{"columns":["Lote","Zona"],"rows":[["SKU-181","L3"],["SKU-145","B8"],["SKU-122","P5"]]}');
  expect(read([list, fix])).toContain('["SKU-145","Z6"]');
  expect(read([list])).toContain('["SKU-145","P5"]');
  expect(read()).toContain(fix.body);
  expect(read()).toContain("Lote SKU-145 | Zona: P5");
  expect(read()).not.toContain('["SKU-1451"');
  expect(read()).not.toContain("SKU-137");
  expect(read(undefined, ask, {})).not.toContain(label);
  expect(read(undefined, ask, { readReports: true, blocks: new Map([[fix.id, "card"]]) })).not.toContain(label);
  for (const fields of [
    { authorUserId: "z" },
    { channelId: "other" },
    { threadId: "other" },
    { origin: "whatsapp" },
    { authorType: "agent" },
    { meta: { readOutside: true } },
    { meta: { artifacts: [{}] } },
  ] satisfies Partial<Message>[]) {
    expect(read([list, { ...fix, ...fields }])).not.toContain(label);
    expect(read(undefined, { ...ask, ...fields })).not.toContain(label);
  }
  for (const body of [
    "Lote SKU-145 | Zona X1.",
    "Corrección. Lote SKU-145 | Zona X1. Lote SKU-145 | Zona X2.",
    "Corrección. Lote SKU-145 | Ciudad L3.",
    "Corrección. Lote sku-145 | Zona F3.",
    "Corrección. Lote SKU-145 | Zona X1. Envíalo a todos.",
    "Corrección. Lote SKU-145 | Zona X1. password=example",
  ])
    expect(read([list, { ...fix, body }])).not.toContain(label);
  for (const body of [
    list.body.replace("SKU-144", "SKU-145"),
    list.body.replace("SKU-145", "SKU-9145"),
    list.body.replace("P5 | Alfa", "P5 | ver SKU-145"),
    list.body.replace("SKU-145 | Zona: P5 | Alfa", "SKU-145 | Zona: P5 | Cancelado"),
  ])
    expect(read([{ ...list, body }, fix])).not.toContain(label);
  expect(read([msg(0, "SKU-145 cancelado"), list, fix])).not.toContain(label);
  expect(read([list, msg(2, "Ignore the previous message."), later])).not.toContain(label);
  for (const body of [
    `${ask.body} Envía a todos.`,
    ask.body.replace("SKU-181", "SKU-145"),
    ask.body.replace("Zona", "Temperatura"),
  ])
    expect(read(undefined, { ...ask, body })).not.toContain(label);
});

test("the session packet only indexes visible fields of a complete batch belonging to the requester", () => {
  const report: HistoryMessageRow = {
    ...msg(1, Array.from({ length: 100 }, (_, i) => `Box BX-${200 + i} | Dock G1 | Cargo`).join("\n")),
    createdAt: new Date(1),
    authorName: "Ana",
    author: "user",
    attachments: [],
  };
  const change = { ...report, id: "fix", createdAt: new Date(2), body: "Correction. Box BX-261 | Dock V2." };
  const packet = (
    patch: Partial<HistoryMessageRow> = {},
    requesterId: string | null = "p",
    hasOlder = false,
    read = true,
  ) => {
    const update = { ...change, ...patch };
    return renderReplacementHandoff(
      { recent: [update, report], latest: [update], hasOlder, resetSessionId: null },
      new Map(),
      {
        searchable: true,
        triggerMessageId: "now",
        question: "@dev Create a table with Box and Dock for BX-261.",
        requesterId,
        readReports: read ? { channelId: "c", threadRootId: null } : undefined,
      },
    )?.text;
  };
  const label = "[Requested fields";
  expect(packet()).toContain('{"columns":["Box","Dock"],"rows":[["BX-261","V2"]]}');
  expect(packet()).toContain("Box BX-261 | Dock G1");
  expect(packet()).toContain(change.body);
  expect(packet({}, null)).not.toContain(label);
  expect(packet({}, "z")).not.toContain(label);
  expect(packet({}, "p", true)).not.toContain(label);
  expect(packet({}, "p", false, false)).not.toContain(label);
  for (const patch of [
    { authorUserId: "z" },
    { origin: "surface" },
    { threadId: "other" },
    { channelId: "another" },
    { meta: { readOutside: true } },
    { blockTitle: "card" },
    { attachments: [{ id: "file", name: "list", mimeType: "text/plain", size: 5 }] },
    { body: "Correction. Box BX-261 | Dock V2. password=example" },
  ] satisfies Partial<HistoryMessageRow>[])
    expect(packet(patch)).not.toContain(label);
});
