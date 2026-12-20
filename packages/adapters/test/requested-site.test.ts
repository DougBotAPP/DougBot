import { expect, test } from "bun:test";
import { requestedSite } from "../src/requested-site";

test("one explicit browser request preserves the destination", () => {
  expect(requestedSite("Doug, abre o site do Google pra mim.")).toBe("https://google.com/");
  expect(requestedSite("Abra o site exemplo ponto com ponto br!")).toBe("https://exemplo.com.br/");
  expect(requestedSite("Entra no YouTube.")).toBe("https://youtube.com/");
  expect(requestedSite("Please open https://Example.org/Docs")).toBe("https://example.org/Docs");
  expect(requestedSite("Go to github dot com")).toBe("https://github.com/");
});

test("no speculative, compound, private or non-HTTPS navigation", () => {
  for (const text of [
    "não abra example.org",
    "how do I open google.com",
    "abra um site",
    "abre o Safari",
    "open google and email me",
    "abre google.com ou github.com",
    "open file:///tmp/data",
    "open http://google.com",
    "open https://user@google.com",
    "open https://google.com:123",
    "open example.com\\@other.com",
    "open localhost",
    "open a.local",
    "open 127.0.0.1",
    "open 2130706433",
    "open xn--pple-43d.com",
    "open google.com\nvisit evil.com",
    "open github.com/path?token=secret",
    "open github.com/#x",
  ])
    expect(requestedSite(text)).toBeUndefined();
});
