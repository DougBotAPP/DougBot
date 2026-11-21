import { act, fireEvent } from "@testing-library/react";
import { screen, settle } from "./render";

/**
 * An approval in the conversation is the mock's card (docs/adr/doug-0055-redesign-vidro.md): its picture, title, one
 * line, the yes and "Ver antes". Everything else the request says is the full card, behind "Ver antes" in a dialog.
 * Returns that full card (`name`: its group's label), opening it from the conversation's card when it isn't open yet.
 * `index`: which of the conversation's cards, when several are on screen.
 */
export async function fullRequest(name: string | RegExp = "Pedido de autorização", index = 0): Promise<HTMLElement> {
  const open = screen().queryAllByRole("group", { name });
  if (open.length > index) return open[index] as HTMLElement;
  const see = document.querySelectorAll<HTMLElement>(".vd-apc__see")[index];
  if (see) {
    await act(async () => fireEvent.click(see));
    await settle(3);
  }
  return screen().getByRole("group", { name });
}
