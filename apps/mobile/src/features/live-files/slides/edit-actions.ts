import { LOCAL } from "@dougbot/live";
import { deleteSlides, duplicateSlide, moveSlide, type SlideView, setHidden } from "@dougbot/live/slides";
import type { TFunction } from "i18next";
import type * as Y from "yjs";
import type { HeaderMenuItem } from "@/ui";
import { moveTarget } from "./logic";

/** The list stays in place after duplication. The pager opens the new copy. */
export function slideEditActions(
  t: TFunction,
  doc: Y.Doc,
  slide: Pick<SlideView, "id" | "index" | "hidden">,
  count: number,
  attempt: (run: () => void) => void,
  confirm: (t: TFunction, n: number, go: () => void) => void,
  onCopy?: (id: string) => void,
): HeaderMenuItem[] {
  const { id, index, hidden } = slide;
  const items: HeaderMenuItem[] = [
    {
      icon: "copy",
      sf: "plus.square.on.square",
      label: t("live.slides.rail.duplicate"),
      onPress: () =>
        attempt(() => {
          const copy = duplicateSlide(doc, id, LOCAL);
          onCopy?.(copy);
        }),
    },
  ];
  for (const step of [-1, 1] as const) {
    const to = moveTarget(index, count, step);
    if (to !== null)
      items.push({
        icon: step < 0 ? "up" : "down",
        sf: step < 0 ? "arrow.up" : "arrow.down",
        label: step < 0 ? t("live.slides.rail.moveUp") : t("live.slides.rail.moveDown"),
        onPress: () => attempt(() => moveSlide(doc, id, to, LOCAL)),
      });
  }
  items.push(
    {
      icon: hidden ? "eye" : "eyeoff",
      sf: hidden ? "eye" : "eye.slash",
      label: hidden ? t("live.slides.rail.show") : t("live.slides.rail.hide"),
      onPress: () => attempt(() => setHidden(doc, id, !hidden, LOCAL)),
    },
    {
      icon: "trash",
      sf: "trash",
      label: t("live.slides.rail.delete"),
      destructive: true,
      onPress: () => confirm(t, index + 1, () => attempt(() => deleteSlides(doc, [id], LOCAL))),
    },
  );
  return items;
}
