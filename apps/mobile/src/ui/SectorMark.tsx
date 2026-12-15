import { type SectorLook, sectorMarkSvg } from "@dougbot/ui/brand/sector-marks";
import { useMemo } from "react";
import { SvgXml } from "react-native-svg";

export function SectorMark({ group: { color, icon }, size = 20 }: { group: SectorLook; size?: number }) {
  const xml = useMemo(() => sectorMarkSvg({ color, icon }), [color, icon]);
  return <SvgXml xml={xml} width={size} height={size} accessible={false} />;
}
