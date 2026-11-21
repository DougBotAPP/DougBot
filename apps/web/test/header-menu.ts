import { act, fireEvent, within } from "@testing-library/react";
import { screen, settle } from "./render";

/**
 * The conversation header's "···" (docs/adr/doug-0055-redesign-vidro.md): the search, threads, pins, members and the
 * group's settings moved into it. Opens it with the keyboard, like any of our menus, and returns the item.
 */
export async function headerItem(name: string | RegExp): Promise<HTMLElement> {
  const header = screen().getByRole("main").querySelector(".channel__header") as HTMLElement;
  const more = within(header).getByRole("button", { name: "Mais" });
  await act(async () => {
    fireEvent.keyDown(more, { key: "Enter" });
    fireEvent.keyUp(more, { key: "Enter" });
  });
  await settle(2);
  return within(screen().getByRole("menu", { name: "Mais" })).getByRole(
    typeof name === "string" && name.startsWith("Membros do grupo") ? "menuitemcheckbox" : "menuitem",
    { name },
  );
}

/** Picks an item of the header's "···" and lets what it opens settle. */
export async function fromHeader(name: string | RegExp): Promise<void> {
  const item = await headerItem(name);
  await act(async () => fireEvent.click(item));
  await settle(3);
}
