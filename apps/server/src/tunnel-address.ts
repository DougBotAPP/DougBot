import { sha256 } from "@dougbot/engine";

export const addressLabel = (id: string) => `d-${sha256(id).slice(0, 20)}`;

export const tunnelStatuses = ["starting", "ready", "unavailable", "capacity", "suspended", "owner_required"] as const;
export type TunnelStatus = (typeof tunnelStatuses)[number];
