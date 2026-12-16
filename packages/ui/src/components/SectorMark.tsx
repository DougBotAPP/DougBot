import { useMemo } from "react";
import { type SectorLook, sectorMarkSvg } from "../brand/sector-marks";

export function SectorMark({ group: { color, icon }, size = 20 }: { group: SectorLook; size?: number }) {
  const src = useMemo(
    () => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sectorMarkSvg({ color, icon }))}`,
    [color, icon],
  );
  return (
    <img className="ac-sectormark" src={src} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  );
}
