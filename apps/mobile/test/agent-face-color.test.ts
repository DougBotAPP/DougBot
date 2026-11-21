import { expect, test } from "bun:test";
import { iconColorOf } from "../src/brand/bots";

test("an agent's color maps to the nearest of the icon family's (the redesign's faces)", () => {
  // The team's own: Rosa pink, Sony cyan, Kiara yellow, Junin blue, Chess violet, Mark orange.
  expect(iconColorOf("#EC4899")).toBe("pink");
  expect(iconColorOf("#22D3EE")).toBe("cyan");
  expect(iconColorOf("#FACC15")).toBe("yellow");
  expect(iconColorOf("#60A5FA")).toBe("blue");
  expect(iconColorOf("#A78BFA")).toBe("violet");
  expect(iconColorOf("#FB923C")).toBe("orange");
  // The free colors: turquoise reads cyan, fuchsia pink; a gray, white; a bad value, white.
  expect(iconColorOf("#2DD4BF")).toBe("cyan");
  expect(iconColorOf("#E879F9")).toBe("violet");
  expect(iconColorOf("#9CA3AF")).toBe("white");
  expect(iconColorOf("nope")).toBe("white");
});
