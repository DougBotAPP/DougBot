import { act, fireEvent, within } from "@testing-library/react";
import { screen, settle } from "./render";

/**
 * The composer's "+" (docs/adr/doug-0055-redesign-vidro.md): attach, the emoji picker (with GIFs and stickers) and a
 * voice message moved into its menu. Opens it with the keyboard, like any of our menus, and picks `item`.
 */
export async function fromPlus(item: string | RegExp, composer?: HTMLElement): Promise<void> {
  const card = (composer?.closest(".ac-composer") as HTMLElement | null) ?? screen().getByRole("main");
  const plus = within(card).getAllByRole("button", { name: "Anexar e mais" })[0] as HTMLElement;
  await act(async () => {
    fireEvent.keyDown(plus, { key: "Enter" });
    fireEvent.keyUp(plus, { key: "Enter" });
  });
  await settle(2);
  const pick = within(screen().getByRole("menu", { name: "Anexar e mais" })).getByRole("menuitem", { name: item });
  await act(async () => fireEvent.click(pick));
  await settle(3);
}
