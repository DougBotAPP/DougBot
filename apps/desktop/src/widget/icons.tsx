import { widgetIcons } from "@dougbot/ui/home-widgets/icons";
import { createElement } from "react";

export function Icon({ name, className, size = 20 }: { name: string; className?: string; size?: number }) {
  const shapes = Object.hasOwn(widgetIcons, name) ? widgetIcons[name] : widgetIcons.widgets;
  return (
    <svg
      className={`ic ${className ?? ""}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      {shapes?.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }))}
    </svg>
  );
}
