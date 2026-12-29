import { memo } from "react";
import Svg, { Circle, G, Path, Rect } from "react-native-svg";
import { TAB_GLYPH_BOLD, TAB_GLYPH_GEOMETRY, TAB_GLYPH_STROKE, TAB_GLYPH_WEB_SCALE, type TabGlyph } from "./tabGlyphs";

const WEB_STROKE = Number((TAB_GLYPH_STROKE / TAB_GLYPH_WEB_SCALE).toFixed(3));

/**
 * Vector renderer for the tab bar's glyphs (`tabGlyphs.ts`), used by the web bottom tab bar so every tab icon
 * matches the native outline/filled states cleanly at any display scale without rasterizing through Skia.
 */
export const TabGlyphSvg = memo(function TabGlyphSvg({
  glyph,
  selected,
  color,
  size = 22,
}: {
  glyph: TabGlyph;
  selected: boolean;
  color: string;
  size?: number;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {glyph === "chat" ? (
        <Path
          d={TAB_GLYPH_GEOMETRY.chat.bubble}
          fill={selected ? color : "none"}
          stroke={color}
          strokeWidth={TAB_GLYPH_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : glyph === "portal" ? (
        <G
          scale={TAB_GLYPH_WEB_SCALE}
          fill="none"
          stroke={color}
          strokeWidth={WEB_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <Path d={TAB_GLYPH_GEOMETRY.portal.roof} fill="none" stroke={color} />
          {selected ? (
            <Path d={TAB_GLYPH_GEOMETRY.portal.selectedBody} fill={color} fillRule="evenodd" stroke="none" />
          ) : (
            <Path d={TAB_GLYPH_GEOMETRY.portal.outlineBody} fill="none" stroke={color} />
          )}
        </G>
      ) : glyph === "decisions" ? (
        <G
          fill="none"
          stroke={color}
          strokeWidth={selected ? TAB_GLYPH_BOLD : TAB_GLYPH_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <Circle
            cx={TAB_GLYPH_GEOMETRY.decisions.circle.cx}
            cy={TAB_GLYPH_GEOMETRY.decisions.circle.cy}
            r={TAB_GLYPH_GEOMETRY.decisions.circle.r}
          />
          <Path d={TAB_GLYPH_GEOMETRY.decisions.check} />
        </G>
      ) : glyph === "review" ? (
        <G
          scale={TAB_GLYPH_WEB_SCALE}
          fill="none"
          stroke={color}
          strokeWidth={WEB_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {selected ? (
            <Path d={TAB_GLYPH_GEOMETRY.review.selectedBody} fill={color} fillRule="evenodd" stroke="none" />
          ) : (
            <>
              <Rect
                x={TAB_GLYPH_GEOMETRY.review.outlineRect.x}
                y={TAB_GLYPH_GEOMETRY.review.outlineRect.y}
                width={TAB_GLYPH_GEOMETRY.review.outlineRect.width}
                height={TAB_GLYPH_GEOMETRY.review.outlineRect.height}
                rx={TAB_GLYPH_GEOMETRY.review.outlineRect.rx}
              />
              <Path d={TAB_GLYPH_GEOMETRY.review.outlinePlay} />
            </>
          )}
        </G>
      ) : glyph === "tools" ? (
        <G
          fill={selected ? color : "none"}
          stroke={color}
          strokeWidth={TAB_GLYPH_STROKE}
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {TAB_GLYPH_GEOMETRY.tools.tiles.map(([x, y]) => (
            <Rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width={TAB_GLYPH_GEOMETRY.tools.size}
              height={TAB_GLYPH_GEOMETRY.tools.size}
              rx={TAB_GLYPH_GEOMETRY.tools.rx}
            />
          ))}
        </G>
      ) : (
        <G fill="none" stroke={color} strokeWidth={TAB_GLYPH_STROKE} strokeLinecap="round" strokeLinejoin="round">
          <Path d={TAB_GLYPH_GEOMETRY.bell.body} fill={selected ? color : "none"} />
          <Path d={TAB_GLYPH_GEOMETRY.bell.clapper} />
        </G>
      )}
    </Svg>
  );
});
