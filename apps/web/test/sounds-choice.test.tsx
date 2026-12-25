import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { SOUND_STYLES } from "@dougbot/ui/sfx";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { setSoundChoice, soundChoice } from "@/lib/sounds";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

afterEach(() => {
  cleanup();
  setSoundChoice("drop");
});

test("Sua conta › Sons: every style and none in one select, which a phone shows whole", async () => {
  await renderApp(`/org/${ORG_ID}/settings/account`, { api: createFakeApi(seedState()) });
  await settle(8);
  const pick = screen().getByRole("combobox", { name: "Sons" });
  expect(pick.textContent).toBe("Gota");
  await act(async () => fireEvent.click(pick));
  await settle(2);
  const options = screen().getAllByRole("option");
  expect(options.map((o) => o.textContent)).toEqual(["Gota", "Harpa", "Kalimba", "Cristal", "Brisa", "Sem som"]);
  expect(options.length).toBe(SOUND_STYLES.length + 1);
  await act(async () => fireEvent.click(options[3] as Element));
  await settle(2);
  expect(soundChoice()).toBe("crystal");
  expect(pick.textContent).toBe("Cristal");
});
