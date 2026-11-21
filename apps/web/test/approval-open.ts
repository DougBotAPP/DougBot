import { act, fireEvent } from "@testing-library/react";
import { screen, settle } from "./render";

/**
 * An approval in the conversation is the mock's card (docs/adr/doug-0055-redesign-vidro.md): its picture, title, one
 * line, the yes and "Ver antes". Everything else the request says is the full card, behind "Ver antes" in a dialog.
 * Returns that full card (`name`: its group's label), opening it from the conversation's card when it isn't open yet.
 * `index`: which of the conversation's cards, when several are on screen.
 */
export async function fullRequest(name: string | RegExp = "Pedido de autorização", index = 0): Promise<HTMLElement> {
  // The conversation's card is a group of the same name (`.vd-apc`): the full card is the other one.
  const full = () =>
    screen()
      .queryAllByRole("group", { name })
      .filter((el) => !el.classList.contains("vd-apc"));
  const open = full();
  if (open.length > index) return open[index] as HTMLElement;
  const see = document.querySelectorAll<HTMLElement>(".vd-apc__see")[index];
  if (see) {
    await act(async () => fireEvent.click(see));
    await settle(3);
  }
  const card = full()[0];
  if (!card) throw new Error(`no full request card named ${String(name)}`);
  return card;
}

/** The conversation's own card for a request (the mock's): a group with the request's name for screen readers. */
export const compactRequest = (name: string | RegExp = "Pedido de autorização") =>
  screen()
    .getAllByRole("group", { name })
    .find((el) => el.classList.contains("vd-apc")) as HTMLElement;
