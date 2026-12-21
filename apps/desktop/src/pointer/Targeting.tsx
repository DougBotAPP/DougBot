import { Icon, Kbd } from "@dougbot/ui";
import { type MouseEvent, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useHost } from "../app";
import type { PointerAgent, ScreenHitRect, ScreenHitTarget } from "../host/types";
import { AgentFace, BrandFace } from "../ui/bits";
import { moveFrame } from "./motion";
import { contains, MAX_PINS, type Pin, type Point, region } from "./selection";

export function Face({ agent, small = false }: { agent?: PointerAgent; small?: boolean }) {
  const size = small ? "xs" : "sm";
  return !agent || agent.isRightHand ? <BrandFace size={size} /> : <AgentFace agent={agent} size={size} />;
}

function Frame({ rect, dragging, number }: { rect: ScreenHitRect; dragging?: boolean; number?: number }) {
  const frame = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (frame.current) moveFrame(frame.current, rect, !!dragging);
  }, [rect, dragging]);
  return (
    <div ref={frame} className="pt-frame" data-dragging={dragging || undefined} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      {number && (
        <span className="pt-number" style={{ left: Math.max(-10, 4 - rect.x), top: Math.max(-10, 4 - rect.y) }}>
          {number}
        </span>
      )}
    </div>
  );
}

export function PinnedFrames({ pins, pointing }: { pins: Pin[]; pointing: boolean }) {
  return pins.map((pin, index) => (
    <Frame key={pin.id} rect={pin.hit.rect} number={pointing || pins.length > 1 ? index + 1 : undefined} />
  ));
}

export function sameHit(previous: ScreenHitTarget | null, next: ScreenHitTarget | null) {
  if (!previous || !next) return previous === next;
  return (
    previous.app === next.app &&
    previous.bundleId === next.bundleId &&
    previous.role === next.role &&
    previous.surroundingText === next.surroundingText &&
    previous.label === next.label &&
    previous.text === next.text &&
    previous.windowTitle === next.windowTitle &&
    previous.selection === next.selection &&
    previous.rect.x === next.rect.x &&
    previous.rect.y === next.rect.y &&
    previous.rect.width === next.rect.width &&
    previous.rect.height === next.rect.height
  );
}

export function Targeting({
  agent,
  name,
  pins,
  initial,
  hover,
  onHover,
  onPick,
  onCancel,
  onCycle,
  onUndo,
}: {
  agent?: PointerAgent;
  name: string;
  pins: Pin[];
  initial: Point;
  hover: ScreenHitTarget | null;
  onHover: (hit: ScreenHitTarget | null) => void;
  onPick: (hit: ScreenHitTarget | null, more: boolean) => void;
  onCancel: () => void;
  onCycle: (step: number) => void;
  onUndo: () => void;
}) {
  const { t } = useTranslation();
  const host = useHost();
  const head = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLDivElement>(null);
  const cursor = useRef(initial);
  const start = useRef<Point | null>(null);
  const pending = useRef<{ point: Point; more: boolean } | null>(null);
  const resolvePick = useEffectEvent((hit: ScreenHitTarget | null, more: boolean) => {
    if (hit || !more) onPick(hit, more);
  });
  const [drag, setDrag] = useState<ScreenHitRect | null>(null);
  const locate = useRef<(point: Point) => void>(() => {});

  const position = useCallback((point: Point) => {
    cursor.current = point;
    const label = head.current;
    if (!label) return;
    label.style.transform = `translate3d(${point.x}px, ${point.y}px, 0)`;
    label.classList.toggle("pt-cursor--left", point.x > window.innerWidth - 180);
    label.classList.toggle("pt-cursor--above", point.y > window.innerHeight - 64);
    hint.current?.classList.toggle("pt-hint--top", point.y > window.innerHeight - 100);
  }, []);

  useLayoutEffect(() => position(initial), [initial, position]);

  useEffect(() => {
    let active = true;
    let busy = false;
    let queued: Point | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    let backdrop: ScreenHitTarget | null = null;
    let nextAt = 0;
    const flush = async () => {
      if (!active || busy || !queued || start.current) return;
      const delay = nextAt - performance.now();
      if (delay > 0 && !pending.current) {
        timer ??= setTimeout(() => {
          timer = undefined;
          void flush();
        }, delay);
        return;
      }
      const point = queued;
      queued = null;
      busy = true;
      nextAt = performance.now() + (host.platform === "windows" ? 32 : 20);
      const hit = await host.pointerHit(point.x, point.y, point === pending.current?.point).catch(() => null);
      busy = false;
      if (!active || start.current) return;
      const click = pending.current;
      const foreground =
        hit &&
        contains(hit.rect, cursor.current) &&
        hit.rect.width * hit.rect.height <= window.innerWidth * window.innerHeight * 0.7;
      if (click || foreground) {
        clearTimeout(settle);
        settle = undefined;
      }
      if (click) {
        if (point === click.point) {
          pending.current = null;
          const current = hit && contains(hit.rect, point) ? hit : null;
          if (
            host.platform === "mac" &&
            (!current || current.rect.width * current.rect.height > window.innerWidth * window.innerHeight * 0.7)
          ) {
            // An inaccessible canvas often reports the whole window. Only
            // capture a small area around the click, visible before sending.
            const width = Math.min(320, window.innerWidth),
              height = Math.min(180, window.innerHeight);
            resolvePick(
              {
                app: current?.app || t("desktop.pointer.screen"),
                role: "region",
                label: t("desktop.pointer.area"),
                rect: {
                  x: Math.min(window.innerWidth - width, Math.max(0, Math.round(point.x - width / 2))),
                  y: Math.min(window.innerHeight - height, Math.max(0, Math.round(point.y - height / 2))),
                  width,
                  height,
                },
              },
              click.more,
            );
          } else resolvePick(current, click.more);
          if (click.more) {
            if (point.x === cursor.current.x && point.y === cursor.current.y) onHover(current);
            else queued = cursor.current;
          }
        }
      } else if (foreground) {
        onHover(hit);
      } else {
        backdrop = hit;
        settle ??= setTimeout(() => {
          settle = undefined;
          if (!start.current && !pending.current)
            onHover(backdrop && contains(backdrop.rect, cursor.current) ? backdrop : null);
        }, 105);
      }
      void flush();
    };
    locate.current = (point) => {
      queued = point;
      void flush();
    };
    locate.current(cursor.current);
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(settle);
    };
  }, [host, onHover, t]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        if (start.current) {
          start.current = null;
          setDrag(null);
          locate.current(cursor.current);
        } else onCancel();
      } else if (event.key === "Tab") onCycle(event.shiftKey ? -1 : 1);
      else if (
        event.key === "Enter" &&
        !start.current &&
        !pending.current &&
        (pins.length || (hover && contains(hover.rect, cursor.current)))
      ) {
        if (pins.length) onPick(null, false);
        else {
          const point = { ...cursor.current };
          pending.current = { point, more: false };
          locate.current(point);
        }
      } else if ((event.key === "Backspace" || event.key === "Delete") && pins.length) onUndo();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [hover, onCancel, onCycle, onPick, onUndo, pins.length]);

  const pointOf = (event: MouseEvent) => ({ x: Math.round(event.clientX), y: Math.round(event.clientY) });
  const moving = (event: MouseEvent) => {
    const point = pointOf(event);
    position(point);
    if (pending.current) return;
    if (start.current) {
      setDrag(region(start.current, point));
      return;
    }
    locate.current(point);
  };
  const release = (event: MouseEvent) => {
    if (!start.current || event.button !== 0) return;
    const point = pointOf(event);
    const rect = region(start.current, point);
    const hit = hover && contains(hover.rect, start.current) ? hover : null;
    start.current = null;
    setDrag(null);
    position(point);
    if (!rect) {
      pending.current = { point, more: event.shiftKey };
      locate.current(point);
      return;
    }
    const selected = {
      app: hit?.app || t("desktop.pointer.screen"),
      role: "region",
      rect,
      label: t("desktop.pointer.area"),
    };
    onPick(selected, event.shiftKey);
    if (event.shiftKey) locate.current(point);
  };
  const frame = drag ?? (pins.some((pin) => sameHit(pin.hit, hover)) ? null : hover?.rect);
  return (
    <div
      className="pt-targeting"
      role="application"
      aria-label={t("desktop.pointer.point")}
      onMouseMove={moving}
      onMouseDown={(event) => {
        if (event.button !== 0 || pending.current) return;
        start.current = pointOf(event);
        void host.pointerLocked(true).catch(() => {});
      }}
      onMouseUp={release}
    >
      {frame && <Frame rect={frame} dragging={!!drag} />}
      <div className="pt-cursor" ref={head} aria-hidden="true">
        <Icon className="pt-arrow" name="pointerTool" />
        <span className="pt-tag">
          {drag ? (
            <>
              <Icon name="crop" size={14} />
              {drag.width} × {drag.height}
            </>
          ) : (
            <>
              <span className="pt-identity" key={agent?.id}>
                <Face agent={agent} small />
                <b>{name}</b>
              </span>
              {hover?.app && (
                <span key={hover.app} className="pt-tag__app">
                  {hover.app}
                </span>
              )}
            </>
          )}
        </span>
      </div>
      <div className="pt-hint" ref={hint} role="status">
        {pins.length ? (
          <>
            <strong>
              <Icon name="layers" size={16} />
              {pins.length}/{MAX_PINS}
            </strong>
            <span>
              <Kbd>Enter</Kbd>
              {t("desktop.pointer.ask")}
            </span>
            <span>
              <Kbd>⌫</Kbd>
              {t("desktop.pointer.undo")}
            </span>
          </>
        ) : (
          <>
            <strong>
              <Icon name="pointer" size={16} />
              {t("desktop.pointer.clickOrDrag")}
            </strong>
            <span>
              <Kbd>Shift</Kbd>
              {t("desktop.pointer.add")}
            </span>
            <span>
              <Kbd>Tab</Kbd>
              {t("desktop.pointer.agent")}
            </span>
          </>
        )}
        <Kbd>Esc</Kbd>
      </div>
    </div>
  );
}
