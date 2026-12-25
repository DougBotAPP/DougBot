import { Children, type ReactNode } from "react";
import { View } from "react-native";
import { usePane } from "./pane";
import { columnsIn } from "./pane-layout";

/**
 * Cards under one another on a phone, side by side where the page has room (docs/adr/doug-0237-big-screens.md): each
 * at least `min` wide, in even columns. `inset` is what the page keeps at each side of them.
 */
export function PaneGrid({
  min,
  gap,
  inset,
  children,
}: {
  min: number;
  gap: number;
  inset: number;
  children?: ReactNode;
}) {
  const room = usePane().width - 2 * inset;
  const columns = columnsIn(room, min, gap);
  const width = columns > 1 ? Math.floor((room - gap * (columns - 1)) / columns) : ("100%" as const);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap }}>
      {Children.map(children, (child) => (child ? <View style={{ width }}>{child}</View> : null))}
    </View>
  );
}
