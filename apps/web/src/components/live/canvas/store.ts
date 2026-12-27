import { nextFrame } from "@dougbot/client";
import type { LiveRoom } from "@dougbot/client/live";
import { compareStack } from "@dougbot/live";
import { readShape, type ShapeView, shapesMapOf } from "@dougbot/live/canvas";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import * as Y from "yjs";

/**
 * A canvas's shapes as plain data, kept in step with the document by re-reading only the shapes a change touched
 * (ADR 0196 §2: a canvas holds up to 5,000 shapes, and an agent or a person moving one shouldn't re-read them all).
 * Each unchanged shape keeps its object, so the shapes drawn from it don't redraw. Redraws wait for the next frame,
 * so a burst of changes (a drag, an agent placing images) draws once a frame.
 */
export interface ShapesSnapshot {
  /** In drawing order: frames first, then the rest, each by stacking key. */
  list: readonly ShapeView[];
  byId: ReadonlyMap<string, ShapeView>;
  version: number;
}

const byDrawing = (a: ShapeView, b: ShapeView) =>
  Number(b.type === "frame") - Number(a.type === "frame") || compareStack(a, b);

/** Immutable ReadonlyMap view over one snapshot's list and index table (O(1) per frame, zero cross-frame aliasing). */
function snapshotMap(
  list: readonly ShapeView[],
  indexById: ReadonlyMap<string, number>,
): ReadonlyMap<string, ShapeView> {
  return {
    get size() {
      return list.length;
    },
    get(id: string) {
      const idx = indexById.get(id);
      return idx === undefined ? undefined : list[idx];
    },
    has(id: string) {
      return indexById.has(id);
    },
    forEach(cb: (value: ShapeView, key: string, map: ReadonlyMap<string, ShapeView>) => void, thisArg?: unknown) {
      for (const item of list) cb.call(thisArg, item, item.id, this);
    },
    *entries(): MapIterator<[string, ShapeView]> {
      for (const item of list) yield [item.id, item] as [string, ShapeView];
    },
    *keys(): MapIterator<string> {
      for (const item of list) yield item.id;
    },
    *values(): MapIterator<ShapeView> {
      for (const item of list) yield item;
    },
    [Symbol.iterator](): MapIterator<[string, ShapeView]> {
      return this.entries();
    },
  };
}

export class CanvasShapes {
  private readonly map: Y.Map<Y.Map<unknown>>;
  private views = new Map<string, ShapeView>();
  private list: ShapeView[] = [];
  private indexById = new Map<string, number>();
  private dirtyIds = new Set<string>();
  private orderDirty = true;
  private snap: ShapesSnapshot;
  private readonly listeners = new Set<() => void>();
  private cancel: (() => void) | null = null;

  private attached = false;

  constructor(doc: Y.Doc) {
    this.map = shapesMapOf(doc);
    this.map.forEach((value, id) => {
      this.read(id, value);
    });
    this.snap = this.build(0);
  }

  /** Starts following the document (reading it again whole, in case it changed meanwhile). */
  attach() {
    if (this.attached) return;
    this.attached = true;
    this.views.clear();
    this.dirtyIds.clear();
    this.orderDirty = true;
    this.map.forEach((value, id) => {
      this.read(id, value);
    });
    this.snap = this.build(this.snap.version + 1);
    this.map.observeDeep(this.onChange);
    for (const l of [...this.listeners]) l();
  }

  /** Stops following it (the screen let go of it). */
  detach() {
    if (!this.attached) return;
    this.attached = false;
    this.cancel?.();
    this.cancel = null;
    this.map.unobserveDeep(this.onChange);
  }

  private read(id: string, value: unknown) {
    const prev = this.views.get(id);
    const view = value instanceof Y.Map ? readShape(id, value as Y.Map<unknown>) : null;
    if (view) {
      this.views.set(id, view);
      if (!prev || prev.z !== view.z || (prev.type === "frame") !== (view.type === "frame")) {
        this.orderDirty = true;
      } else {
        this.dirtyIds.add(id);
      }
    } else if (prev) {
      this.views.delete(id);
      this.orderDirty = true;
    }
  }

  private build(version: number): ShapesSnapshot {
    if (this.orderDirty) {
      const list = [...this.views.values()].sort(byDrawing);
      const indexById = new Map<string, number>();
      for (let i = 0; i < list.length; i++) indexById.set((list[i] as ShapeView).id, i);
      this.list = list;
      this.indexById = indexById;
      this.orderDirty = false;
      this.dirtyIds.clear();
      return { list, byId: snapshotMap(list, indexById), version };
    }
    const list = this.list.slice();
    for (const id of this.dirtyIds) {
      const idx = this.indexById.get(id);
      const view = this.views.get(id);
      if (idx === undefined || !view) {
        this.orderDirty = true;
        return this.build(version);
      }
      list[idx] = view;
    }
    this.list = list;
    this.dirtyIds.clear();
    return { list, byId: snapshotMap(list, this.indexById), version };
  }

  private readonly onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
    const dirty = new Set<string>();
    for (const event of events) {
      if (event.target === this.map) {
        for (const key of event.changes.keys.keys()) dirty.add(key);
        continue;
      }
      const first = event.path[0];
      if (typeof first === "string") dirty.add(first);
    }
    for (const id of dirty) this.read(id, this.map.get(id));
    if (!dirty.size) return;
    this.cancel ??= nextFrame(() => {
      this.cancel = null;
      this.snap = this.build(this.snap.version + 1);
      for (const l of [...this.listeners]) l();
    });
  };

  /** The shapes now, as of the last frame. */
  readonly get = (): ShapesSnapshot => this.snap;

  /** The shapes right now, without waiting for the frame (after the person's own edit, to act on it at once). */
  now(): ShapesSnapshot {
    if (this.cancel) {
      this.cancel();
      this.cancel = null;
      this.snap = this.build(this.snap.version + 1);
    }
    return this.snap;
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/** The canvas's shapes for the room's document, redrawn once a frame when they change. */
export function useCanvasShapes(room: LiveRoom): { store: CanvasShapes; snapshot: ShapesSnapshot } {
  const store = useMemo(() => new CanvasShapes(room.doc), [room.doc]);
  useEffect(() => {
    store.attach();
    return () => store.detach();
  }, [store]);
  const snapshot = useSyncExternalStore(store.subscribe, store.get, store.get);
  return { store, snapshot };
}
