import { expect, test } from "bun:test";
import live from "@dougbot/ui/brand/dougbot-avatar";
import { ICON_HEX } from "../src/brand/doug-icons.js";
import still from "../src/brand/dougbot-avatar.js";

test("00a43fde5c: sleeping avatars keep the lighter palette without changing the icon artwork", () => {
  for (const bot of live.ORDEM) {
    for (const cor of Object.values(ICON_HEX)) {
      const options = { bot, cor, estado: "dormindo", id: "asleep" } as const;
      expect(live.avatar(options)).toContain(live.mix(cor, "#2E3136", 0.42));
      expect(still.avatar(options)).toContain(still.mix(cor, "#1A1A1A", 0.84));
      expect(still.avatar(options)).toContain(still.mix(cor, "#1A1A1A", 0.42));
    }
  }
});

test("4447a53156: CarPlay looks aside while working without relying on eye animation", () => {
  for (const tamanho of [16, 59, 60, 120]) {
    const options = { bot: "doug", tamanho, id: "car" } as const;
    expect(still.avatar({ ...options, estado: "trabalhando" })).toBe(still.avatar({ ...options, olhar: "de-lado" }));
    for (const bot of live.ORDEM) {
      const working = { ...options, bot, estado: "trabalhando" } as const;
      expect(live.avatar(working).match(/db-varre/g)).toHaveLength(2);
      expect(still.avatar(working)).not.toContain("db-varre");
    }
  }
});

test("the icon and live drawings agree exactly outside the two platform-specific states", () => {
  for (const bot of live.ORDEM) {
    for (const estado of ["ok", "terminou", "pedindo"] as const) {
      for (const material of ["preto", "vidro", "chapado"] as const) {
        for (const peca of [false, true]) {
          const options = { bot, estado, material, peca, id: "sample" };
          expect(still.avatar(options)).toBe(live.avatar(options));
        }
      }
    }
  }
});
