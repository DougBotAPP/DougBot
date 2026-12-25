/**
 * Where the last touch was. What is pressed in the column beside the page (an iPad's conversations, an iPhone Duo's
 * left page) opens on the page in the room of what was there; what is pressed on the page itself goes over it, with
 * its way back. The last touch and not the press's own component, since a sheet or a request may stand between them.
 */
let inColumn = false;
export const touched = {
  column: () => {
    inColumn = true;
  },
  page: () => {
    inColumn = false;
  },
};
let beside = false;
/** Whether a column stands beside the page now (`WideShell`). */
export const setBeside = (now: boolean) => {
  beside = now;
};
export const openedFromColumn = () => beside && inColumn;
