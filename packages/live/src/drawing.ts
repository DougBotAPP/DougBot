import * as Y from "yjs";
import { isOrderKey, keyBetween, restack, type StackMove } from "./fractional";
import { richFromText } from "./rich/text";
import type { RichDoc } from "./rich/types";
import { richFragment, writeRich } from "./rich/yjs";

type Items = Y.Map<Y.Map<unknown>> | null;

export const richOf = (text: string | RichDoc) => (typeof text === "string" ? richFromText(text) : text);

/** A slide element or canvas shape, after its own validation. Keep the existing editor binding when present. */
export function applyDrawingPatch(
  doc: Y.Doc,
  map: Y.Map<unknown>,
  sets: [string, unknown][],
  deletes: string[],
  text: RichDoc | undefined,
  origin: unknown,
) {
  if (!sets.length && !deletes.length && text === undefined) return;
  doc.transact(() => {
    for (const [key, value] of sets) map.set(key, value);
    for (const key of deletes) if (map.has(key)) map.delete(key);
    if (text !== undefined) {
      const fragment = map.get("text");
      if (fragment instanceof Y.XmlFragment) writeRich(fragment, text);
      else map.set("text", richFragment(text));
    }
  }, origin);
}

/** New slides' elements stack together. A canvas has separate layers for frames and other shapes. */
export function topKey(items: Items, include?: (type: unknown) => boolean) {
  let top: string | null = null;
  items?.forEach((item) => {
    if (!(item instanceof Y.Map) || (include && !include(item.get("type")))) return;
    const z = item.get("z");
    if (typeof z === "string" && (top === null || z > top) && isOrderKey(z)) top = z;
  });
  return keyBetween(top, null);
}

/** Read only stacking data. A layer's order is independent of every other layer's selection. */
export function arrangeDrawing(
  doc: Y.Doc,
  items: Items,
  ids: readonly string[],
  how: StackMove,
  valid: (type: unknown) => boolean,
  origin: unknown,
) {
  if (!items || !ids.length) return;
  const frames: { id: string; z: string }[] = [];
  const others: typeof frames = [];
  items.forEach((item, id) => {
    if (!(item instanceof Y.Map)) return;
    const type = item.get("type");
    if (!valid(type)) return;
    const z = item.get("z");
    (type === "frame" ? frames : others).push({ id, z: typeof z === "string" ? z : "" });
  });
  const keys = [frames, others].flatMap((layer) => (layer.length ? [...restack(layer, ids, how)] : []));
  if (keys.length)
    doc.transact(() => {
      for (const [id, z] of keys) items.get(id)?.set("z", z);
    }, origin);
}
