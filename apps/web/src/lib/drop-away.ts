/**
 * Places outside a board that take what is dragged out of it (ADR 9001 §20): the portal's "Materiais do cliente" tab
 * takes a card or a whole list from the schedule or the board, and the schedule's tab takes them back. A place is
 * marked `[data-drop-away="<where>"]` (on a tab's label: the box is then the whole tab around it); the one under the
 * pointer while something moves gets `data-drop-over`, which the page lights up.
 */

/** A dragged card's group when it is over a place away from the board: `away:<where>`. */
export const AWAY_PREFIX = "away:";

export const awayGroup = (where: string) => `${AWAY_PREFIX}${where}`;

/** What a group names when it is a place away from the board, else null. */
export const awayOf = (group: string) => (group.startsWith(AWAY_PREFIX) ? group.slice(AWAY_PREFIX.length) : null);

const boxOf = (mark: HTMLElement) => mark.closest<HTMLElement>("button, [role='tab'], [role='radio']") ?? mark;

/** Snapshot all `[data-drop-away]` drop targets and their bounding rects once per layout/scroll change. */
export function awayTargets(): { where: string; box: HTMLElement; rect: DOMRect }[] {
  const out: { where: string; box: HTMLElement; rect: DOMRect }[] = [];
  for (const mark of document.querySelectorAll<HTMLElement>("[data-drop-away]")) {
    const where = mark.dataset.dropAway;
    if (!where) continue;
    const box = boxOf(mark);
    const rect = box.getBoundingClientRect();
    if (rect.width > 0) out.push({ where, box, rect });
  }
  return out;
}

/** The place away from the board under a point, if any. */
export function awayAt(x: number, y: number): { where: string; box: HTMLElement } | null {
  for (const t of awayTargets()) {
    const r = t.rect;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { where: t.where, box: t.box };
  }
  return null;
}

let litBox: HTMLElement | null = null;

/** Lights the place a drop would go to (none with null). */
export function lightAway(box: HTMLElement | null) {
  if (box === litBox && (!box || box.hasAttribute("data-drop-over"))) return;
  if (litBox && litBox !== box) delete litBox.dataset.dropOver;
  if (!litBox && !box) {
    for (const lit of document.querySelectorAll<HTMLElement>("[data-drop-over]")) delete lit.dataset.dropOver;
  }
  litBox = box;
  if (box) box.dataset.dropOver = "";
}
