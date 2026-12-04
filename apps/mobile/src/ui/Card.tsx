import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { glassBox, glassLook } from "./glass-look";
import { Row, type RowProps } from "./Row";
import { useTheme } from "./theme";

export interface CardProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * The neutral raised surface (radius 22, flat solid card surface and directional per-side specular bevels, zero
 * box shadow). Rows placed directly inside get a divider between them, inset after the leading avatar.
 */
export function Card({ children, style }: CardProps) {
  const { scheme } = useTheme();
  const look = glassLook(scheme, "card");
  let index = 0;
  const content = Children.map(children, (child) => {
    if (isValidElement<RowProps>(child) && child.type === Row) {
      const divided = index > 0;
      index++;
      return divided ? cloneElement(child, { divider: child.props.divider ?? true }) : child;
    }
    return child;
  });
  return (
    <View style={[glassBox(look, 22), { backgroundColor: look.solid }, style]}>
      <View style={{ borderRadius: 21, overflow: "hidden" }}>{content}</View>
    </View>
  );
}
