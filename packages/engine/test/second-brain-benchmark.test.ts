import { afterEach, expect, test } from "bun:test";
import { schema } from "@dougbot/db";
import { rondaGate, setRonda } from "../src";
import { type Fixture, setup } from "./fixtures";
import { routineRow } from "./routine-fixtures";

let f: Fixture;
afterEach(async () => {
  await f?.close();
});

for (const mode of ["reference", "client and document type"]) {
  test(`ronda retrieval benchmark: the right open commitment by ${mode}`, async () => {
    f = await setup();
    const orgId = f.org.id;
    const personId = f.owner.id;
    const agentId = f.agent.id;
    const { routineId } = await setRonda(f, personId, orgId, agentId, "hourly", "UTC", undefined, {
      scheduledAi: true,
      sources: { sectors: ["drive"] },
    });
    const routine = await routineRow(f, routineId ?? "");
    const clients = [
      "Marfim",
      "Jatobá",
      "Aurora",
      "Horizonte",
      "Cedro",
      "Turmalina",
      "Quartzo",
      "Lótus",
      "Carvalho",
      "Magnólia",
      "Orvalho",
      "Acácia",
      "Cardeal",
      "Íris",
      "Jacarandá",
      "Laranjeira",
    ];
    const topics = ["Contrato", "Fatura", "Proposta", "Orçamento", "Cronograma", "Certidão", "Relatório", "Apólice"];
    const cases = Array.from({ length: 128 }, (_, i) => {
      if (mode === "client and document type") {
        const client = clients[Math.floor(i / topics.length)];
        const topic = topics[i % topics.length];
        return {
          ref: `${topic} de ${client}`,
          title: `${client} - ${topic} final.pdf`.normalize("NFD").replace(/\p{Diacritic}/gu, ""),
          content: `Conferir pendência de ${topic} de ${client} com o responsável.`,
        };
      }
      const kind = ["Contrato", "Fatura", "Proposta", "Orçamento"][i % 4];
      const ref = `${["PO", "NF", "OS", "PRJ"][i % 4]}-${2100 + i}`;
      return {
        ref,
        title: `${kind} ${ref}.pdf`,
        content: `Conferir a versão final do documento ${ref} com o responsável.`,
      };
    });
    const start = Date.UTC(2026, 0, 1);
    await f.db.insert(schema.contextItems).values(
      cases.map((c, i) => ({
        orgId,
        agentId,
        scopeType: "agent",
        scopeId: agentId,
        kind: "open_question" as const,
        content: c.content,
        updatedAt: new Date(start - (i + 1) * 3600000),
      })),
    );
    // Each window receives one shared file. Permute arrival order independently of memory age.
    const arrivals = cases.flatMap((_, i) => cases[(i * 53 + 7) % cases.length] ?? []);
    expect(new Set(arrivals).size).toBe(cases.length);
    await f.db.insert(schema.artifacts).values(
      arrivals.map((c, i) => ({
        orgId,
        title: c.title,
        kind: "file" as const,
        share: "everyone" as const,
        createdByType: "person",
        createdById: personId,
        updatedByType: "person",
        updatedById: personId,
        updatedAt: new Date(start + i * 3600000),
      })),
    );
    let first = 0;
    let shown = 0;
    for (const [i, c] of arrivals.entries()) {
      const now = new Date(start + (i + 0.5) * 3600000);
      const [run] = await f.db
        .insert(schema.routineRuns)
        .values({ orgId, routineId: routine.id, at: now, trigger: "manual", status: "silent" })
        .returning();
      if (!run) throw Error("missing slot");
      const gate = await rondaGate({ db: f.db, now }, { routine, agent: f.agent, personId, run });
      if ("skip" in gate) throw Error("skipped");
      expect(gate.event.text).toContain(c.title);
      const list = String(gate.event.commitments).split("\n");
      if (list[0]?.includes(c.ref)) first++;
      if (list.some((line) => line.includes(c.ref))) shown++;
    }
    console.info("ronda recall", { mode, cases: cases.length, first, shown });
    expect(first).toBe(cases.length);
    expect(shown).toBe(cases.length);
  }, 30000);
}
