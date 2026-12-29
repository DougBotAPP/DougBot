import type { PortalClientColor } from "@dougbot/client";
import { portalClientHue, portalClientInitials } from "@dougbot/client/lib/portal";
import type { CSSProperties } from "react";
import { ChannelPhoto } from "@/components/ProfilePhoto";
import "./portal-mark.css";

/**
 * The client's mark: the logo the team gave it, else a picture lent to it (`photo`: the group named after it), else
 * its initials, on its colour when it has one and on a hue of its name when it has none.
 */
export function ClientMark({
  client,
  logo,
  photo,
  color,
  size = 40,
}: {
  client: string;
  logo?: string;
  photo?: string | null;
  color?: PortalClientColor;
  size?: number;
}) {
  const picture = logo ?? photo;
  if (picture) return <ChannelPhoto icon={picture} size={size} className="portal-mark" />;
  return (
    <span
      className="portal-mark"
      data-client-color={color}
      style={{ "--mark-hue": portalClientHue(client) } as CSSProperties}
      aria-hidden="true"
    >
      {portalClientInitials(client)}
    </span>
  );
}
