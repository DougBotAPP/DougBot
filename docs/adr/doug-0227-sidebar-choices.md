# ADR doug-0227: Each person's rail and sidebar

- Status: accepted
- Date: 2026-12-23

## Context

The rail of pages (doug-0045, addendum 2026-12-08) is a column of icons with a dot where something waits. People asked
to read the pages' names and how much waits, without hovering each one, and to have the rail beside the conversations.

## Decision

1. **The choices are the person's own**, per workspace and on every device: fields of `SidebarView`, beside the rail's
   pages. Each one's default is how the app already was. A client that doesn't know a field leaves it out and the server
   keeps what was saved. A value the server doesn't know is refused, and never read from a row.
2. **`railLook`: `icons` or `names`.** With names the rail is 84 wide, each page's name under its icon, and a page with
   something waiting shows how much in place of the dot. Only a real count becomes a number: the dot of Novidades and
   the usage's level stay dots.
3. **`railSide`: `right` or `left`.** At the left the rail stands at the window's edge, before the conversations, in the
   order the keyboard meets it too, and what it opens goes to its right. The page is never taken down by the change. In
   the Mac app it starts under the title bar, where the window's buttons are.
4. **They are chosen in "Personalizar a barra lateral"**, over the pages, and "Restaurar o padrão" puts all of them back.
   The dialog lives outside the rail, so what it changes there never closes it. A phone has no column to change and
   isn't asked.

## Consequences

A name the column has no room for ends in "…" and is told whole beside it, as every icon's is without names. The buttons
keep the accessible names they had.
