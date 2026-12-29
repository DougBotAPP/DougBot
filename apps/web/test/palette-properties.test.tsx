import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { LOCALE_CODES } from "@dougbot/i18n/locale";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ENG_ID, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle, showIn } from "./render";

afterEach(cleanup);

const labels = () => Array.from(document.querySelectorAll(".ac-palette__label"), (row) => row.textContent);
const type = async (value: string) => {
  const field = document.querySelector(".ac-palette input");
  if (!field) throw new Error("Missing command palette");
  await act(async () => fireEvent.change(field, { target: { value } }));
};

// 0844acfe5a
test("meetings and agent actions follow live language changes, with agent tabs only in search", async () => {
  const { services } = await renderApp(`/org/${ORG_ID}/issues`, { api: createFakeApi(seedState()) });
  await act(async () => fireEvent.keyDown(window, { key: "k", metaKey: true }));
  await settle(6);
  for (const code of LOCALE_CODES) {
    await showIn(services, code);
    const t = services.i18n.t;
    expect(services.i18n.language).toBe(code);
    const meetings = t("meetings.hub.title");
    const option = t("palette.agentOption", { name: "Ada", what: t("palette.agentPage") });
    expect(labels()).toContain(meetings);
    expect(labels()).not.toContain(option);
    await type("Ada");
    expect(labels()).toContain(option);
    await type(meetings);
    expect(labels()).toContain(meetings);
    await type("");
  }
}, 30000);

// ab504478b3 and 188e7ea618
test("a named request prioritizes its agent, other requests start with workspace search", async () => {
  const { services } = await renderApp(`/org/${ORG_ID}/issues`, { api: createFakeApi(seedState()) });
  await act(async () => fireEvent.keyDown(window, { key: "k", ctrlKey: true }));
  await settle(6);
  for (const name of ["", "Ada", "ADA", "ada"])
    for (const punctuation of [", ", ": ", " "]) {
      const text = `${name}${punctuation}Σ-東京-19`.trim();
      await type(text);
      const search = `${services.i18n.t("searchPage.label")} “${text}”`;
      expect(labels()[name ? 1 : 0]).toBe(search);
      if (name) expect(labels()[0]).toBe(services.i18n.t("palette.askLabel", { name: "Ada", text: "Σ-東京-19" }));
    }
});

// 4a010c1058
test("Ctrl and Command K link exactly a nonempty selection, otherwise opening the palette without editing", async () => {
  await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api: createFakeApi(seedState()) });
  await settle(6);
  const text = "Ada";
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }])
    for (let a = 0; a <= text.length; a++)
      for (let b = a; b <= text.length; b++) {
        const field = screen().getByRole("combobox", { name: /Mensagem para/ }) as HTMLTextAreaElement;
        await act(async () => fireEvent.change(field, { target: { value: text } }));
        field.focus();
        field.setSelectionRange(a, b);
        await act(async () => fireEvent.keyDown(field, { key: "k", ...modifier }));
        await settle(2);
        if (a === b) {
          expect(field.value).toBe(text);
          expect(document.querySelector(".ac-palette input")).not.toBeNull();
          await act(async () => fireEvent.keyDown(window, { key: "k", ...modifier }));
          await settle(2);
        } else expect(field.value).toBe(`${text.slice(0, a)}[${text.slice(a, b)}](https://)${text.slice(b)}`);
        expect(document.querySelector(".ac-palette input")).toBeNull();
      }
}, 30000);
