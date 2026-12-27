import { iconSvg } from "@/brand/doug-icons.js";

/**
 * DougBot's official logo, also Doug's own face everywhere (rule 6 of the redesign): the lime piece with the Doug
 * peeking from the corner, drawn once by the identity's code.
 */
export const DOUG_LOGO_XML = iconSvg({ ground: "day", color: "green", face: "normal", pose: "peek" });

/**
 * An SVG's ids made its own (`fp` → `fp-r3`, and every `url(#…)`/`href="#…"` with them): a page that draws the logo
 * several times (a browser) resolves each gradient and clip to the first copy's otherwise, and later copies lose them.
 * On native iOS/Android `SvgXml` scopes its own SVG DOM, so callers skip this there.
 */
export function scopeSvgIds(xml: string, scope: string): string {
  return xml.replace(/\b(id="|url\(#|href="#)([^")]+)("|(?=\)))/g, `$1$2-${scope}$3`);
}
