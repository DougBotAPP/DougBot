import { expect, test } from "bun:test";
import { forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { botDoAgente, corDoBot, lookDoBot } from "../src/brand/dougbot-time";

test("7d86aedebc free figures keep their identity when opened in the picker", () => {
  forAll(
    tuple(
      pick(["constructor", "__proto__", "ariel", "quasar"]),
      pick(["", "  "]),
      pick(["", "CONSTRUCTOR", "__proto__"]),
    ),
    ([word, space, handle]) => {
      const a = { name: space + word + space, handle };
      const bot = botDoAgente(a);
      expect(bot.bot).toBeUndefined();
      expect(bot.figura).toBeDefined();
      const look = lookDoBot(a);
      expect(look.figure).toBe(bot.figura);
      expect(corDoBot(botDoAgente({ ...a, look }))).toBe(corDoBot(bot).toLowerCase());
      expect(botDoAgente({ ...a, builtin: "right_hand", look })).toEqual({ bot: "doug" });
    },
  );
});
