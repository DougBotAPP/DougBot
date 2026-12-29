import { expect, test } from "bun:test";
import { legalDocument, legalDocuments } from "../src/legal";
import { LOCALE_CODES } from "../src/locale";

test("translated legal sections preserve numbering, list lengths and paragraph boundaries", () => {
  for (const kind of ["terms", "privacy"] as const) {
    const english = legalDocuments[kind].en;
    for (const code of LOCALE_CODES) {
      const doc = legalDocument(kind, code);
      expect(legalDocuments[kind][code]).toBe(doc);
      expect(doc.sections).toHaveLength(english.sections.length);
      // 315434bf29. The revision removed the early access pricing promise.
      expect(doc.updated >= "2026-11-03").toBe(true);
      expect(JSON.stringify(doc)).not.toMatch(/[;；]|during early access|durante o acesso antecipado/i);
      // 58762e0d7c. Removing the subprocessor list renumbered every section after it.
      expect(doc.sections.some((s) => s.id === "subprocessors")).toBe(false);
      for (const [i, section] of doc.sections.entries()) {
        expect(section.heading, code).toStartWith(`${i + 1}.`);
        const reference = english.sections[i];
        if (!reference) throw Error(`Extra section ${code}/${section.id}`);
        const shape = (blocks: typeof section.blocks) =>
          blocks.map((b) => (typeof b === "string" ? "p" : b.list.length));
        const actual = shape(section.blocks);
        const expected = shape(reference.blocks);
        // d936b9b28e added extension disclosure to the two source languages only.
        if (kind === "privacy" && section.id === "apps" && code !== "en" && code !== "pt-BR" && actual.length === 1) {
          expect(expected).toEqual(["p", "p"]);
          expect(actual).toEqual(["p"]);
        } else expect(actual, `${kind}/${code}/${section.id}`).toEqual(expected);
      }
    }
  }
});

// fb244a0f3f. The current policy describes the network provider generically in both places.
test("every privacy policy discloses the network intermediary in processing and transfers", () => {
  const network =
    /network provider|provedor de rede|proveedor de red|réseau|Netzwerk|di rete|netwerk|ネットワーク|네트워크|网络|jaringan|ağ sağlayıcı|sieciowych|сетевых/i;
  for (const code of LOCALE_CODES) {
    const doc = legalDocument("privacy", code);
    for (const id of ["agents", "transfers"]) {
      const content = JSON.stringify(doc.sections.find((s) => s.id === id)?.blocks);
      expect(content, code).toMatch(network);
      expect(content, code).not.toMatch(/Cloudflare|Railway/i);
    }
  }
});
