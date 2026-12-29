import { expect, test } from "bun:test";
import { fullLook, normalizeAppearance } from "@dougbot/tokens/look";
import { forAll, pick, tuple } from "@dougbot/ui/testing/property";
import { AGENT_LOOK, validateAppearance, withItsForm } from "../src/appearance";
import { chatPrefsOf, HOME_WIDGETS } from "../src/chat-prefs";

test("af0b862308 a color change keeps the chosen form and material or takes the trade's form", () => {
  forAll(
    tuple(pick(AGENT_LOOK.shapes), pick(AGENT_LOOK.figures), pick(AGENT_LOOK.materials), pick(AGENT_LOOK.colors)),
    ([shape, figure, material, color]) => {
      const patch = { color, eyes: "dots" };
      for (const form of [{ shape }, { figure }, { shape, figure }]) {
        const appearance = { ...form, material };
        expect(withItsForm(patch, { name: "Nia", appearance })).toEqual({ ...appearance, ...patch });
      }
      expect(withItsForm(patch, { name: "Nia", role: "Design" })).toEqual({ ...patch, shape: "petala" });
    },
  );
});

test("all editor choices round trip through validation and invalid fields stay out", () => {
  forAll(
    tuple(pick([...AGENT_LOOK.colors, "#AaBbCc"]), pick(AGENT_LOOK.accessories), pick(AGENT_LOOK.eyes)),
    ([color, accessory, eyes]) => {
      const input = { color, eyes, accessory };
      expect(validateAppearance(input)).toEqual(fullLook(normalizeAppearance(input)));
      for (const field of ["color", "eyes", "accessory", "shape", "figure", "material"] as const) {
        const invalid = { ...input, [field]: "?" };
        expect(() => validateAppearance(invalid)).toThrow();
        expect(normalizeAppearance(invalid)[field]).toBeUndefined();
      }
    },
  );
});

test("preference normalization is idempotent and keeps explicit false and empty lists", () => {
  forAll(tuple(pick(HOME_WIDGETS), pick(HOME_WIDGETS)), ([a, b]) => {
    const clean = chatPrefsOf({
      advanced: false,
      homeHidden: [],
      homeWidgets: [a, "unknown", a, b],
      dmTone: "invalid",
      groupsName: "  ",
    });
    expect(clean).toStrictEqual({ advanced: false, homeHidden: [], homeWidgets: a === b ? [a] : [a, b] });
    expect(chatPrefsOf(clean)).toStrictEqual(clean);
  });
});
