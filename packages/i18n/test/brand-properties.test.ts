import { afterEach, expect, test } from "bun:test";
import { brandText, brandTree, KEPT_KEYS, setClientProductName } from "../src/brand";

afterEach(() => setClientProductName(null));

function grouped(path: string, mask: number, value: string) {
  const segments = path.split(".");
  let node: unknown = value;
  let key = "";
  for (let i = segments.length - 1; i >= 0; i--) {
    key = segments[i] + (key ? `.${key}` : "");
    if (i === 0 || mask & (1 << (i - 1))) {
      node = { [key]: node };
      key = "";
    }
  }
  return node;
}

test("d8f011f557 cea71a778a: a vendor key keeps its attribution at every split between dotted and nested catalog keys", () => {
  for (const name of ["Casa Sol", "DougBot Centro", null]) {
    setClientProductName(name);
    for (const key of KEPT_KEYS) {
      for (const prefix of ["", "en.", "pt-BR.translation."]) {
        const path = prefix + key;
        for (let mask = 0; mask < 2 ** (path.split(".").length - 1); mask++) {
          const text = "Based on agentes.chat by Codari Global, LLC";
          const source = grouped(path, mask, text);
          expect(brandTree(source), `${path} at ${mask}`).toBe(source);
          for (const other of [`${prefix}other${key}`, `${path}.label`]) {
            expect(brandTree(grouped(other, mask, text))).toEqual(
              grouped(other, mask, `Based on ${name ?? "DougBot"} by Codari Global, LLC`),
            );
          }
        }
      }
    }
  }
});

test("repeated client names and vendor phrases protect only their own spans", () => {
  for (const name of ["DougBot DougBot", "Café $&", "agentes.chat Plus", "agentes-chat : DougBot"]) {
    setClientProductName(name);
    for (const vendor of ["DougBot Cloud", "DougBot plan", "plano do DougBot"]) {
      for (const count of [1, 2, 17, 100]) {
        const part = `${name} / ${vendor} / `;
        const suffix = " / https://agentes.chat/install. ";
        const initial = `${part}agentes.chat${suffix}`.repeat(count);
        const expected = (part + name + suffix).repeat(count);
        expect(brandText(initial)).toBe(expected);
        expect(brandText(expected)).toBe(expected);
      }
    }
  }
});
