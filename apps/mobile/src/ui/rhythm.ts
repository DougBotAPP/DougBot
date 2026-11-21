/**
 * The phone's page rhythm, the redesign's (docs/adr/doug-0056-redesign-vidro-celular.md): cards and menus 16 from the
 * screen's sides, titles, labels and list rows 20 (`PAGE_X`), a card's content 16 inside it, a toolbar's controls
 * (Segmented, Filters) 32 tall with their target grown to 44. A menu's rows (the mockups' `.mi`) have 12 above and
 * below and 14 at the sides: 46 with a line of text, 54 with an icon's 30-point tile. A row whose text wraps starts its
 * label where a one-line row's sits: its 21-point line centred in 46.
 */
export const SCREEN_X = 16;
export const PAGE_X = 20;
export const CARD_PAD = 16;
export const TOOL_H = 32;
export const TOUCH = 44;
export const GROUPED_ROW = { minHeight: 46, padX: 14, padY: 12, tallPadY: (46 - 21) / 2 } as const;
