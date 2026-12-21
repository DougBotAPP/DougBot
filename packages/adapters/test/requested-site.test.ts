import { expect, test } from "bun:test";
import { requestedMacApp, requestedMacDestination, requestedSite } from "../src/requested-site";

test("one explicit browser request preserves the destination", () => {
  expect(requestedSite("Doug, abre o site do Google pra mim.")).toBe("https://google.com/");
  expect(requestedSite("Abra o site exemplo ponto com ponto br!")).toBe("https://exemplo.com.br/");
  expect(requestedSite("Entra no YouTube.")).toBe("https://youtube.com/");
  expect(requestedSite("Abre pra mim o You Tube na minha tela")).toBe("https://youtube.com/");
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

test("explicit app commands resolve only to fixed Mac bundles in either language", () => {
  for (const [command, path] of [
    ["Doug, abre o Mail pra mim.", "/System/Applications/Mail.app"],
    ["Abra o Calendário no meu Mac, por favor!", "/System/Applications/Calendar.app"],
    ["Open Calendar", "/System/Applications/Calendar.app"],
    ["Pode abrir o app Notas?", "/System/Applications/Notes.app"],
    ["Open the Notes app", "/System/Applications/Notes.app"],
    ["Abra os Mapas", "/System/Applications/Maps.app"],
    ["Launch Maps", "/System/Applications/Maps.app"],
    ["Abra o Música", "/System/Applications/Music.app"],
    ["Please open Music", "/System/Applications/Music.app"],
    ["Open Finder on my Mac", "/System/Library/CoreServices/Finder.app"],
    ["abre o Safari", "/Applications/Safari.app"],
    ["Open Chrome", "/Applications/Google Chrome.app"],
    ["Abra o Google Chrome", "/Applications/Google Chrome.app"],
    ["Could you open TextEdit?", "/System/Applications/TextEdit.app"],
    ["Abra a calculadora.", "/System/Applications/Calculator.app"],
    ["Open Calculator", "/System/Applications/Calculator.app"],
  ] as const) {
    expect(requestedMacApp(command)).toBe(path);
    expect(requestedMacDestination(command)).toBe(path);
  }
  expect(requestedMacDestination("open Gmail")).toBe("https://mail.google.com/");
});

test("app names alone, indirect requests, paths and additional instructions never launch an app", () => {
  for (const text of [
    "Mail",
    "não abra o Mail",
    "how do I open Finder?",
    "abra o site do Mail",
    "open Mail in my browser",
    "open /tmp/Mail.app",
    "open Terminal",
    "open Chrome --args",
    "open Mail; say hi",
    "open Mail\nopen Notes",
    "open Mail and send a message",
    "abra o Mail e o Calendário",
    "open Safari https://example.org",
  ]) {
    expect(requestedMacApp(text)).toBeUndefined();
    expect(requestedMacDestination(text)).toBeUndefined();
  }
});
