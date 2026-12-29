import { expect, test } from "bun:test";
import { agentGrammar } from "@dougbot/client/lib/grammar";
import { initialsOf } from "@dougbot/tokens/names";
import { forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { personInitials } from "../../src/features/chats/native-row-logic";
import { genderOf, initialOf } from "../../src/features/shared/logic";

test("d0f6539a57 avatar initials skip decorative words and never split supplementary letters", () => {
  forAll(tuple(pick(["🌴 ", " 👋 ", ""]), pick(["a", "É", "𐐨"]), pick(["d", "𐐧"])), ([prefix, a, b]) => {
    const name = `${prefix + a + b}a`;
    expect(initialOf(name)).toBe(a.toUpperCase());
    expect(personInitials(name)).toBe((a + b).toUpperCase());
    expect(personInitials(`${name} Ana`)).toBe(`${a}A`.toUpperCase());
  });
});

test("4313a3dbb9 a name in Han, kana or Hangul takes one whole glyph on both platforms", () => {
  forAll(tuple(pick(["佐", "キ", "は", "김", "𠀀"]), pick(["", "子", " 子", " 花子"])), ([first, rest]) => {
    for (const initials of [initialsOf, personInitials]) expect(initials(first + rest)).toBe(first);
  });
});

test("09820447c7 generational suffixes yield to surnames only after two words", () => {
  forAll(
    tuple(pick(["Jr.", "Sr.", "II", "III", "IV", "Júnior", "Filho", "Neto", "Sobrinho"]), pick([" ", "  ", "\t"])),
    ([suffix, gap]) => {
      for (const initials of [initialsOf, personInitials]) {
        expect(initials(["Ana", "Souza", suffix].join(gap))).toBe("AS");
        expect(initials(["Ana", suffix].join(gap))).toBe(`A${suffix[0]}`);
      }
    },
  );
});

test("9776778acc 843c1749d2 agent grammar agrees across clients even with a display label", () => {
  forAll(
    tuple(pick(["Iris", " ÍRIS ", "íris", "Ada", "Theo", "Doug"]), pick([" (Design)", " · Dev", ""])),
    ([name, label]) => {
      const feminine = name !== "Theo" && name !== "Doug";
      expect(genderOf(name)).toBe(feminine ? "F" : "M");
      expect(agentGrammar(name, name + label)).toEqual({
        name: name + label,
        context: feminine ? "female" : undefined,
      });
    },
  );
});
