import { widgetIcons } from "@dougbot/ui/home-widgets/icons";
import { createElement, memo, type ReactNode } from "react";

const shapeCache = new Map<string, ReactNode[]>();

function iconShapes(name: string): ReactNode[] | undefined {
  const key = Object.hasOwn(widgetIcons, name) ? name : "widgets";
  let cached = shapeCache.get(key);
  if (!cached) {
    const shapes = widgetIcons[key];
    if (!shapes) return undefined;
    cached = shapes.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }));
    shapeCache.set(key, cached);
  }
  return cached;
}

export const Icon = memo(function Icon({
  name,
  className,
  size = 20,
}: {
  name: string;
  className?: string;
  size?: number;
}) {
  return (
    <svg
      className={`ic ${className ?? ""}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      {iconShapes(name)}
    </svg>
  );
});
