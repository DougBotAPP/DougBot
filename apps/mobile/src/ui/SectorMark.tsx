import { type SectorLook, sectorMarkSvg } from "@dougbot/ui/brand/sector-marks";
import { memo, useMemo } from "react";
import { SvgXml } from "react-native-svg";

export const SectorMark = memo(
  function SectorMark({ group: { color, icon }, size = 20 }: { group: SectorLook; size?: number }) {
    const xml = useMemo(() => sectorMarkSvg({ color, icon }), [color, icon]);
    return <SvgXml xml={xml} width={size} height={size} accessible={false} />;
  },
  (prev, next) =>
    prev.size === next.size && prev.group.color === next.group.color && prev.group.icon === next.group.icon,
);
