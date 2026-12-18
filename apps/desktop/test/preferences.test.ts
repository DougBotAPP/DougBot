import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";
import { systemLocale } from "../src/i18n/locale";
import { readPref, writePref } from "../src/preferences";

setupDom();
afterEach(() => localStorage.clear());

test("old preferences still apply until DougBot sets its own value, including false and null", () => {
  localStorage.setItem("agentes.desktop.locale", '"pt-BR"');
  localStorage.setItem("agentes.desktop.notify", "true");
  expect(systemLocale()).toBe("pt-BR");
  expect(readPref("notify", false)).toBe(true);
  writePref("locale", "en");
  writePref("notify", false);
  expect(readPref("notify", true)).toBe(false);
  expect(systemLocale()).toBe("en");
  expect(localStorage.getItem("dougbot.desktop.locale")).toBe('"en"');
  expect(localStorage.getItem("agentes.desktop.locale")).toBe('"pt-BR"');
  writePref("locale", null);
  expect(readPref("locale", "auto")).toBeNull();
});
