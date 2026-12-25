import { expect, test } from "bun:test";
import * as planner from "../src/connectors/native/google/slides-plan";

test("marks the transformed corners of an image in slide coordinates", () => {
  const locate = Reflect.get(planner, "slideImagePosition");
  expect(typeof locate).toBe("function");
  const deck = {
    pageSize: { width: { magnitude: 200, unit: "PT" }, height: { magnitude: 100, unit: "PT" } },
    slides: [
      {
        objectId: "slide",
        pageElements: [
          {
            objectId: "photo",
            image: {},
            size: { width: { magnitude: 40, unit: "PT" }, height: { magnitude: 20, unit: "PT" } },
            transform: { shearX: -1, shearY: 1, translateX: 50, translateY: 10, unit: "PT" },
          },
        ],
      },
    ],
  };
  expect(locate(deck, "slide", "photo")).toEqual([
    [25, 10],
    [25, 50],
    [15, 50],
    [15, 10],
  ]);
  expect(locate(deck, "slide", "missing")).toBeNull();
});
