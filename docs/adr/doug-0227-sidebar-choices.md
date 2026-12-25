# ADR doug-0227: Each person's rail and sidebar

- Status: accepted
- Date: 2026-12-23

## Context

The rail of pages (doug-0045, addendum 2026-12-08) is a column of icons with a dot where something waits. People asked
to read the pages' names and how much waits, without hovering each one, and to have the rail beside the conversations. Who answers a
WhatsApp number asked for its conversations in the same list as everyone else's.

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
5. **`whatsapp`: off, or each number the person answers as a part of the conversations.** Under the pinned, what is
   unread first and then the latest, five at most, the unread messages on the part's name and a way to the number's page.
   Its unread conversations count in Não lidas, which lists them alone. Only the numbers whose people the person is one
   of (`whatsappMine`): never one they only manage, nor one shared from another workspace. The server already refuses
   those conversations to anyone else, and counts nothing for them. The lists are WhatsApp's own reads, asked for while a
   part is open and made again by `whatsapp.changed`; the total is `unreadChats` of the overview, with no list read.

## Consequences

A name the column has no room for ends in "…" and is told whole beside it, as every icon's is without names. The buttons
keep the accessible names they had.

WhatsApp's part has no place where the sidebar is a column of faces, in a search, in a category, nor in the phone apps.

## Addendum 2026-12-25 · Custom mode

On the web and desktop, the rail and the conversations can each stand on either side. When they share a side, the
rail stays at the window’s edge. Custom mode keeps a draft in the workspace while the conversation remains mounted.
Save merges only layout fields into the member’s current view, so a pin or category added on another device survives.
Reset Interface restores the layout defaults in the draft. Cancel discards it.

The first save takes the existing local list width into the account. The chosen width follows the person between
devices and fits the available window on each. Collapsing the list remains local. Compact screens keep the drawer.
