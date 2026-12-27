import { type SectorLook, sectorMarkSvg } from "../brand/sector-marks";

const SECTOR_URL_CACHE_MAX = 256;
const sectorUrlCache = new Map<string, string>();

function sectorMarkUrl(color: SectorLook["color"], icon: SectorLook["icon"]): string {
  const key = `${color}|${icon}`;
  let url = sectorUrlCache.get(key);
  if (!url) {
    url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sectorMarkSvg({ color, icon }))}`;
    if (sectorUrlCache.size >= SECTOR_URL_CACHE_MAX) {
      const oldest = sectorUrlCache.keys().next().value;
      if (oldest !== undefined) sectorUrlCache.delete(oldest);
    }
    sectorUrlCache.set(key, url);
  }
  return url;
}

export function SectorMark({ group: { color, icon }, size = 20 }: { group: SectorLook; size?: number }) {
  const src = sectorMarkUrl(color, icon);
  return (
    <img className="ac-sectormark" src={src} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  );
}
