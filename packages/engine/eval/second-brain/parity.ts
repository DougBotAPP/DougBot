// Run with the absolute path to the installed @tobilu/qmd@2.9.0 dist/index.js.
// Keep upstream model runtimes out of the server image and normal offline tests.
import assert from "node:assert/strict";
import { qmdLex } from "../../src/context/qmd";

const sdk = Bun.argv[2];
if (!sdk) throw Error("Pass the installed QMD SDK entry point");
const { createStore } = await import(sdk);
const store = await createStore({ dbPath: ":memory:" });
const now = new Date().toISOString();
const docs = [
  { id: "a", title: "Revisão", body: "Anexo do contrato PO-7401 vencido" },
  { id: "b", title: "Contrato PO-7401", body: "Pagamento amanhã" },
  { id: "c", title: "Anexo de contrato", body: "Outro cliente PO-7402" },
  { id: "d", title: "Launch", body: "Customer review and product approval" },
];
const queries = [
  "PO-7401",
  "contrato",
  '"anexo de contrato"',
  "contrato -vencido",
  "pagam",
  "revisao",
  "launch review",
  "missing",
];
try {
  for (const doc of docs) {
    const hash = new Bun.CryptoHasher("sha256").update(doc.body).digest("hex");
    store.internal.insertContent(hash, doc.body, now);
    store.internal.insertDocument("memory", `${doc.id}.md`, doc.title, hash, now, now);
  }
  const actual = qmdLex(
    docs,
    queries.map((q) => [q]),
  );
  for (const [i, q] of queries.entries()) {
    const expected = await store.searchLex(q);
    assert.deepEqual(
      actual[i],
      expected.map((h: { filepath: string; score: number }) => ({
        file: h.filepath.slice("qmd://memory/".length, -3),
        score: h.score,
      })),
      q,
    );
  }
  console.info("QMD searchLex parity", queries.length, "queries");
} finally {
  await store.close();
}
