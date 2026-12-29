import { expect, test } from "bun:test";
import { initLiveDoc, LOCAL } from "@dougbot/live";
import { addSlide, readDeck, slideIdsOf } from "@dougbot/live/slides";
import { forAll, int, pick, tuple } from "@dougbot/ui/testing/property";
import type { TFunction } from "i18next";
import * as Y from "yjs";
import { slideEditActions } from "../../src/features/live-files/slides/edit-actions";

test("list and pager actions preserve slide identity, move bounds, copy selection and delete confirmation", () => {
  const t = ((key: string) => key) as TFunction;
  forAll(
    tuple(int(1, 7), int(0, 20), pick([true, false])),
    ([n, position, pager]) => {
      const doc = new Y.Doc();
      try {
        initLiveDoc(doc, "slides");
        for (let i = 1; i < n; i++) addSlide(doc, { layout: "blank" }, LOCAL);
        const ids = slideIdsOf(doc);
        const index = position % n;
        const id = ids[index];
        if (!id) throw Error("slide missing");
        const copies: string[] = [];
        let approved = false;
        const menu = () => {
          const slide = readDeck(doc).slides.find((s) => s.id === id);
          if (!slide) throw Error("lost current slide");
          return slideEditActions(
            t,
            doc,
            slide,
            n,
            (run) => run(),
            (_, at, go) => {
              expect(at).toBe(index + 1);
              if (approved) go();
            },
            pager ? (copy) => copies.push(copy) : undefined,
          );
        };
        const press = (icon: string) => {
          const action = menu().find((a) => a.icon === icon);
          if (!action) throw Error(icon);
          action.onPress();
        };
        expect(menu().map((a) => a.icon)).toEqual([
          "copy",
          ...(index ? ["up"] : []),
          ...(index + 1 < n ? ["down"] : []),
          "eyeoff",
          "trash",
        ]);
        expect(
          menu()
            .filter((a) => a.destructive)
            .map((a) => a.icon),
        ).toEqual(["trash"]);
        if (n > 1) {
          const delta = index ? -1 : 1;
          press(delta < 0 ? "up" : "down");
          expect(slideIdsOf(doc)[index + delta]).toBe(id);
          press(delta < 0 ? "down" : "up");
          expect(slideIdsOf(doc)).toEqual(ids);
        }
        press("eyeoff");
        expect(readDeck(doc).slides[index]?.hidden).toBe(true);
        press("eye");
        press("trash");
        expect(slideIdsOf(doc)).toEqual(ids);
        press("copy");
        const after = slideIdsOf(doc);
        expect(after).toHaveLength(n + 1);
        expect(after[index]).toBe(id);
        expect(ids).not.toContain(after[index + 1] as string);
        expect(copies).toEqual(pager ? [after[index + 1]] : []);
        approved = true;
        press("trash");
        expect(slideIdsOf(doc)).toEqual(after.filter((x) => x !== id));
      } finally {
        doc.destroy();
      }
    },
    { runs: 48 },
  );
});
