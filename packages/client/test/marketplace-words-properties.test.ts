import { expect, test } from "bun:test";
import { marketplaceWords } from "../src/lib/marketplace-words";

test("3823b10df5: the three visibility choices retain compact, distinct phone labels", () => {
  for (const locale of ["en", "en-US", "pt", "pt-BR"]) {
    const { org, public: server, everywhere } = marketplaceWords(locale).publishing;
    const labels = [org, server, everywhere];
    expect(new Set(labels).size).toBe(3);
    for (const label of labels) {
      expect(label).toBe(label.trim());
      expect(label.length).toBeGreaterThan(0);
      expect(label.length).toBeLessThanOrEqual(19);
      expect(label.split(/\s+/).length).toBeLessThanOrEqual(3);
    }
    expect(labels.join("").length).toBeLessThanOrEqual(46);
  }
});
