import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

/** Memória as notes (docs/adr/doug-0045-simple-mode.md, addendum 2026-11-26). */

afterEach(() => cleanup());

test("a note being edited never carries its words into the next one opened", async () => {
  await renderApp(`/org/${ORG_ID}/memory?note=onboarding`, { api: createFakeApi(seedState(), { seed: true }) });
  await settle(8);
  const click = async (el: Element) => {
    await act(async () => fireEvent.click(el));
    await settle(6);
  };
  await click(screen().getByRole("button", { name: "Editar" }));
  const box = screen().getByRole("textbox", { name: "Onboarding" });
  await act(async () => fireEvent.change(box, { target: { value: "rascunho do onboarding" } }));
  const deploy = [...document.querySelectorAll(".memo__item")].find((x) => x.textContent?.startsWith("Deploy"));
  await click(deploy as Element);
  expect(screen().queryByDisplayValue("rascunho do onboarding")).toBeNull();
  await click(screen().getByRole("button", { name: "Editar" }));
  expect((screen().getByRole("textbox", { name: "Deploy" }) as HTMLTextAreaElement).value).toContain(
    "Só de segunda a quinta",
  );
});
