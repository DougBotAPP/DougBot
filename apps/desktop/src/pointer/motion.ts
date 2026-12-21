import { type KeyboardEvent, type MouseEvent, type PointerEvent, useCallback, useLayoutEffect, useRef } from "react";
import type { Host, ScreenHitRect } from "../host/types";
import { mix, prefersReducedMotion, springKeyframes } from "../notch/spring-motion";
import { inView, type Pin, type Point, placePanel, type Size } from "./selection";

const animations = new WeakMap<HTMLElement, Animation>();
const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });
const dimensions = (element: HTMLElement) => ({ width: element.offsetWidth, height: element.offsetHeight });
const translate = (point: Point) => `translate3d(${point.x}px, ${point.y}px, 0)`;

function spring(element: HTMLElement, duration: number, frame: (progress: number) => Keyframe) {
  animations.get(element)?.cancel();
  if (!element.animate || prefersReducedMotion()) return;
  const frames = springKeyframes({ response: 1, dampingFraction: 0.9 }, frame, 24);
  const animation = element.animate(frames, { duration });
  animations.set(element, animation);
  const release = () => {
    if (animations.get(element) === animation) animations.delete(element);
  };
  void animation.finished.then(release, release);
}

export function moveFrame(element: HTMLElement, target: ScreenHitRect, dragging: boolean) {
  const before = dragging ? target : element.getBoundingClientRect();
  const width = Math.max(1, target.width);
  const height = Math.max(1, target.height);
  const scaleX = before.width / width;
  const scaleY = before.height / height;
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
  element.style.transform = translate(target);
  if (dragging) {
    animations.get(element)?.cancel();
    return;
  }
  const stretch = Math.max(scaleX, scaleY, 1 / scaleX, 1 / scaleY);
  const animate = stretch < 3 && Math.hypot(before.x - target.x, before.y - target.y) < 480;
  spring(element, animate ? 175 : 145, (progress) => ({
    transform: animate
      ? `${translate({ x: mix(before.x, target.x, progress), y: mix(before.y, target.y, progress) })} scale(${mix(scaleX, 1, progress)}, ${mix(scaleY, 1, progress)})`
      : `${translate(target)} scale(${mix(0.985, 1, progress)})`,
    opacity: animate ? 1 : progress,
  }));
}

export function dismiss(root: HTMLElement | null, close: () => void) {
  if (!root?.animate || prefersReducedMotion()) return close();
  if (root.inert) return;
  root.inert = true;
  const exit = root.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 105, easing: "ease-out", fill: "forwards" });
  root.querySelector(".pt-panel")?.animate([{ scale: "1" }, { scale: "0.985" }], { duration: 105, easing: "ease-out" });
  exit.onfinish = () => {
    if (root.isConnected) close();
  };
}

type Placement = { point: Point; size: Size; above: boolean };
type Drag = { origin: Point; start: Point; pointerId: number };

const voiceRows = ".pt-live > *, .pt-foot > :not(.pt-live)";

function voiceZones(panel: HTMLElement, point: Point) {
  const rows = panel.querySelectorAll<HTMLElement>(voiceRows);
  const zones: ScreenHitRect[] = [];
  for (const row of rows) {
    if (!row.offsetWidth || !row.offsetHeight) continue;
    if (row.offsetParent !== panel) return undefined;
    zones.push({ x: point.x + row.offsetLeft, y: point.y + row.offsetTop, ...dimensions(row) });
  }
  return zones;
}

const positionKey = "pointer.floating.position";
function savedPosition() {
  try {
    const point = JSON.parse(localStorage.getItem(positionKey) ?? "null");
    if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) return { x: point.x as number, y: point.y as number };
  } catch {}
}
export function usePanelMotion(
  pointing: boolean,
  pins: Pin[],
  passThrough?: Host["pointerPanel"],
  sidebar = false,
  compact = false,
  remember = false,
) {
  const dragged = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const placement = useRef<Placement | null>(null);
  const floating = useRef<Placement | null>(null);
  const manualPosition = useRef<Point | undefined>(undefined);
  const anchors = useRef<ScreenHitRect[]>([]);
  const clipped = sidebar && pins.length === 0;
  const publish = useCallback(() => {
    const position = placement.current;
    if (!passThrough || !position) return;
    const node = panel.current;
    const voice = node?.hasAttribute("data-live");
    void passThrough(
      drag.current || node?.querySelector('.pt-agents [aria-expanded="true"]')
        ? null
        : { ...position.point, ...position.size },
      voice,
      node && voice && !drag.current ? voiceZones(node, position.point) : undefined,
      clipped || (sidebar && node?.hasAttribute("data-wayland")),
      compact,
    ).catch(() => {});
  }, [passThrough, clipped, sidebar, compact]);
  useLayoutEffect(() => {
    if (pointing || !placement.current) anchors.current = pins.map((pin) => pin.hit.rect);
  }, [pins, pointing]);

  const move = (point: Point) => {
    const node = panel.current;
    const old = placement.current;
    if (!node || !old) return;
    old.point = inView(point, old.size, viewport());
    manualPosition.current = old.point;
    node.style.transform = translate(old.point);
    if (!drag.current) publish();
  };

  const cancelMove = () => {
    const active = drag.current;
    if (!active) return false;
    drag.current = null;
    move(active.origin);
    return true;
  };

  useLayoutEffect(() => {
    const node = panel.current;
    if (pointing || !node) {
      floating.current = null;
      return;
    }
    const layers = new Map<HTMLElement, { top: number; height: number }>();
    const layout = () => {
      const size = dimensions(node);
      const bounds = viewport();
      if (sidebar) {
        node.removeAttribute("data-above");
        const point = { x: bounds.width - size.width - 12, y: 12 };
        node.style.transform = translate(point);
        placement.current = { point, size, above: false };
        publish();
        return;
      }
      const old = placement.current ?? (compact && manualPosition.current ? null : floating.current);
      if (remember && !old && !manualPosition.current) manualPosition.current = savedPosition();
      if (compact && !old && !manualPosition.current)
        manualPosition.current = { x: bounds.width - size.width - 32, y: bounds.height - size.height - 96 };
      floating.current = null;
      const live = node.hasAttribute("data-live");

      const point =
        old && !live
          ? inView(
              {
                x: old.point.x + (old.size.width - size.width) / 2,
                y: old.point.y + (old.above ? old.size.height - size.height : 0),
              },
              size,
              bounds,
            )
          : placePanel(
              compact ? [] : anchors.current,
              size,
              bounds,
              manualPosition.current ?? (live ? { x: (bounds.width - size.width) / 2, y: 16 } : undefined),
            );
      const target = anchors.current.at(-1);
      const above = !live && (old?.above ?? (!!target && point.y + size.height <= target.y));
      node.toggleAttribute("data-above", above);
      node.style.transform = translate(point);
      placement.current = { point, size, above };
      publish();
      const glass = node.querySelector<HTMLElement>(".pt-glass");
      const heightChanged = !live && old && old.size.height !== size.height && size.height > 0;
      const delta = old ? old.point.y - point.y : 0;
      if (heightChanged && glass) {
        const transform = new DOMMatrixReadOnly(getComputedStyle(glass).transform);
        const ratio = (old.size.height * transform.m22) / size.height;
        spring(glass, 290, (progress) => ({
          transform: `translateY(${mix(delta + transform.m42, 0, progress)}px) scaleY(${mix(ratio, 1, progress)})`,
        }));
      }
      for (const layer of node.querySelectorAll<HTMLElement>("[data-flow]")) {
        const top = layer.offsetTop + (layer.querySelector<HTMLElement>(".pt-dock")?.offsetTop ?? 0);
        const height = layer.offsetHeight;
        const previous = layers.get(layer);
        if (heightChanged) {
          const shift =
            (previous?.top ?? top) - top + delta + new DOMMatrixReadOnly(getComputedStyle(layer).transform).m42;
          const reveal = layer.dataset.flow === "stream" ? Math.max(0, height - (previous?.height ?? 0)) : 0;
          if (shift || reveal)
            spring(layer, 290, (progress) => ({
              transform: `translateY(${mix(shift, 0, progress)}px)`,
              ...(reveal ? { clipPath: `inset(0 0 ${mix(reveal, 0, progress)}px 0)` } : {}),
            }));
        }
        layers.set(layer, { top, height });
      }
      for (const layer of layers.keys()) if (!node.contains(layer)) layers.delete(layer);
      if (!old) {
        node.style.transformOrigin = target
          ? `${Math.max(0, Math.min(size.width, target.x + target.width / 2 - point.x))}px ${above ? "100%" : "0"}`
          : "50% 50%";
        spring(node, 300, (progress) => ({
          opacity: Math.min(1, progress * 1.5),
          scale: String(mix(0.955, 1, progress)),
          translate: `0 ${mix(above ? 8 : -8, 0, progress)}px`,
        }));
      }
    };
    layout();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(layout);
    observer?.observe(node);
    const observedRows = new Set<HTMLElement>();
    const refreshRows = () => {
      if (!observer) return;
      const current = new Set(node.hasAttribute("data-live") ? node.querySelectorAll<HTMLElement>(voiceRows) : []);
      for (const row of observedRows) {
        if (current.has(row)) continue;
        observer.unobserve(row);
        observedRows.delete(row);
      }
      for (const row of current) {
        if (observedRows.has(row)) continue;
        observer.observe(row);
        observedRows.add(row);
      }
    };
    refreshRows();
    const changes =
      observer && typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            refreshRows();
            if (records.some((record) => record.attributeName === "aria-expanded")) publish();
          })
        : null;
    changes?.observe(node, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-live", "aria-expanded"],
    });
    window.addEventListener("resize", layout);
    const abort = () => {
      if (placement.current && drag.current) {
        manualPosition.current = drag.current.origin;
        placement.current.point = drag.current.origin;
        node.style.transform = translate(drag.current.origin);
        drag.current = null;
        publish();
      }
    };
    window.addEventListener("blur", abort);
    return () => {
      changes?.disconnect();
      observer?.disconnect();
      window.removeEventListener("resize", layout);
      window.removeEventListener("blur", abort);
      drag.current = null;
      if (!sidebar && !node.hasAttribute("data-live")) floating.current = placement.current;
      placement.current = null;
      if (passThrough) void passThrough(null).catch(() => {});
    };
  }, [pointing, passThrough, publish, sidebar, compact, remember]);

  const save = () => {
    if (!remember || !manualPosition.current) return;
    try {
      localStorage.setItem(positionKey, JSON.stringify(manualPosition.current));
    } catch {}
  };

  const grip = {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (!placement.current || event.button !== 0 || !event.isPrimary) return;
      dragged.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = {
        start: { x: event.clientX, y: event.clientY },
        origin: placement.current.point,
        pointerId: event.pointerId,
      };
      publish();
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      const active = drag.current;
      if (!active || active.pointerId !== event.pointerId) return;
      if (!dragged.current && Math.hypot(event.clientX - active.start.x, event.clientY - active.start.y) < 4) return;
      dragged.current = true;
      move({
        x: active.origin.x + event.clientX - active.start.x,
        y: active.origin.y + event.clientY - active.start.y,
      });
    },
    onLostPointerCapture() {
      if (drag.current && dragged.current) save();
      drag.current = null;
      publish();
    },
    onPointerCancel: cancelMove,
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (!placement.current || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
      event.preventDefault();
      const { point } = placement.current;
      const step = event.shiftKey ? 40 : 8;
      move({
        x: point.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0),
        y: point.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0),
      });
      save();
    },
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.detail === 1 || !placement.current) return;
      move(placePanel(anchors.current, placement.current.size, viewport()));
    },
  };
  return { panel, grip, cancelMove, dragged };
}
