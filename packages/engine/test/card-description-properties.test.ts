import { expect, test } from "bun:test";
import { sheetTag } from "@dougbot/ui/blocks/card-sheet";
import { ValidationError } from "../src/errors";
import { describedByBlock, ownWords } from "../src/portal-card-block";

test("c318413e0a beadd04534: replacing a block preserves the whole briefing or refuses an overflow before writing", () => {
  const id = Bun.randomUUIDv7();
  const tag = sheetTag(id);
  for (const length of [100, 16999, 17000]) {
    const block = { id, text: "a".repeat(length) };
    const space = 20000 - block.text.length - tag.length - 4;
    for (const delta of [-2, -1, 0, 1, 2]) {
      const briefing = `${"b".repeat(space + delta - 2)}🍏`;
      const initial = describedByBlock({ id, text: "Primeiro" }, briefing);
      const replace = () => describedByBlock(block, ownWords(initial, id));
      if (delta > 0) {
        expect(replace).toThrow(ValidationError);
        continue;
      }
      const card = replace();
      expect(card.length).toBe(20000 + delta);
      expect(ownWords(card, id)).toBe(briefing);
      expect(card.split(tag)).toHaveLength(2);
      expect(describedByBlock(block, ownWords(card, id))).toBe(card);
    }
  }
});

test("beadd04534: a block reference inside the briefing is text, only a marker on its own line ends the work", () => {
  const id = Bun.randomUUIDv7();
  const tag = sheetTag(id);
  for (const newline of ["\n", "\r\n"]) {
    for (const literal of [`Veja ${tag}`, `${tag} está no histórico`, `Leia ${tag} antes de editar`]) {
      const own = [literal, sheetTag(Bun.randomUUIDv7()), "Não apagar a data"].join(newline);
      expect(ownWords(own, id)).toBe(own);
      for (const marker of [tag, ` \t${tag}  `]) {
        const description = [literal, "Post", marker, own].join(newline);
        expect(ownWords(description, id)).toBe(own);
      }
    }
  }
});
