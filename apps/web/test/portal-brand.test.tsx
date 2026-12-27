import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { cleanup, within } from "@testing-library/react";
import { createFakeApi, fakePortalOf, meWithRole, ORG_ID, seedLegacyState } from "./fake-api";
import { click, pick, typeIn } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

afterEach(() => cleanup());

async function settings(member = false) {
  const state = seedLegacyState({ authConfig: { approvalPortal: true, approvalPortalEmbedded: true } });
  if (member) meWithRole(state, ["assign_work"]);
  const api = createFakeApi(state);
  const portal = fakePortalOf.get(api);
  if (!portal) throw new Error("Missing portal");
  portal.branding.domains.push("aprovar.luz.example");
  await renderApp(`/org/${ORG_ID}/settings/portal`, { api });
  await settle(5);
  return portal;
}

test("an agency previews a long name and high contrast colors and saves an allowed portal domain", async () => {
  const portal = await settings();
  await click(screen().getByRole("button", { name: "Personalizar portal" }));
  const dialog = within(screen().getByRole("dialog"));
  const name = "Luz".repeat(26);
  await typeIn(dialog.getByLabelText("Nome da agência"), name);
  await typeIn(dialog.getByLabelText("Cor principal"), "#fff");
  const save = dialog.getByRole("button", { name: "Salvar" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  await typeIn(dialog.getByLabelText("Cor principal"), "#ffffff");
  await typeIn(dialog.getByLabelText("Cor de destaque"), "#000000");
  const style = dialog.getByText(name).parentElement?.style;
  expect(style?.getPropertyValue("--cp-on-primary")).toBe("#000000");
  expect(style?.getPropertyValue("--cp-on-accent")).toBe("#ffffff");
  await pick(dialog.getByRole("combobox"), "aprovar.luz.example");
  await click(save);
  await settle(3);
  expect(portal.branding.brand).toEqual({
    name,
    primary: "#ffffff",
    accent: "#000000",
    logo: null,
    domain: "aprovar.luz.example",
  });
});

test("managing clients alone never unlocks the agency's identity", async () => {
  await settings(true);
  expect(screen().getByRole("button", { name: "Adicionar cliente" })).toBeTruthy();
  expect(screen().queryByRole("button", { name: "Personalizar portal" })).toBeNull();
});
