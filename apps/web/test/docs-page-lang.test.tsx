import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, fireEvent } from "@testing-library/react";
import { docLang } from "@/docs/doug-docs";
import { createFakeApi, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

/* The docs have a language switch of their own: the document says what the page shows, or Chrome offers to translate a
   page already in the reader's language. */
describe("the docs say their language on the document", () => {
  test("the page's language is the document's, follows its switch, and the app's own comes back on leaving", async () => {
    await renderApp("/docs/install-on-a-server", { api: createFakeApi(seedState({ me: null })) });
    await settle(6);
    expect(document.documentElement.lang).toBe("pt-BR");
    expect(document.body.textContent).toContain("endereço HTTPS público");
    expect(document.body.textContent).toContain("https://dougbot.app/install/vps | sh");
    expect(document.body.textContent).toContain("https://dougbot.app/install | sh");
    fireEvent.click(screen().getByRole("combobox", { name: "Idioma" }));
    fireEvent.click(await screen().findByRole("option", { name: "English" }));
    await settle(6);
    expect(screen().getByRole("heading", { level: 1 }).textContent).toBe("Install DougBot on a server");
    expect(document.documentElement.lang).toBe("en");
    expect(document.body.textContent).toContain("public HTTPS address");
    expect(document.body.textContent).toContain("https://dougbot.app/install/vps/en | sh");
    cleanup();
    expect(document.documentElement.lang).not.toBe("en");
  });

  test("the open source page, written in Portuguese and English only, says which of the two it shows", () => {
    expect(docLang("open-source", "es")).toBe("en");
    expect(docLang("open-source", "pt-BR")).toBe("pt-BR");
    expect(docLang("install-on-a-server", "es")).toBe("es");
    expect(docLang(undefined, "de")).toBe("de");
  });
});
