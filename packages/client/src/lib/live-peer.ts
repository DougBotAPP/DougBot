/** Negotiation between two people in a voice room (ADR doug-0006). */
export const ROOM_ICE = [{ urls: "stun:stun.l.google.com:19302" }];
export const ROOM_PING_MS = 20_000;
export const ICE_RESTART_MS = 4000;
export const TRACK_MAP_WAIT_MS = 1500;

export type RoomSignal<Description, Candidate> =
  | { kind: "desc"; description?: Description }
  | { kind: "ice"; candidate?: Candidate }
  | { kind: "tracks"; map?: Record<string, string> };

export interface RoomPeer<Connection, Stream, Candidate> {
  pc: Connection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  /** Streams from the host awaiting the map that identifies each agent's voice. */
  unknown: Map<string, Stream>;
  /** ICE candidates received before the remote description was set. */
  pendingIce: Candidate[];
  /** Each peer serializes its own signaling steps. */
  queue: Promise<void>;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
}

export function roomPeer<Connection, Stream, Candidate>(
  pc: Connection,
  me: string,
  userId: string,
): RoomPeer<Connection, Stream, Candidate> {
  return {
    pc,
    polite: me < userId,
    makingOffer: false,
    ignoreOffer: false,
    unknown: new Map(),
    pendingIce: [],
    queue: Promise.resolve(),
    reconnectTimer: null,
  };
}

/** When offers cross, only the polite peer yields. Browsers roll back automatically. */
export function offerDecision(peer: { makingOffer: boolean; polite: boolean }, type: string, signalingState: string) {
  if (type !== "offer" || (!peer.makingOffer && signalingState === "stable")) return "accept";
  return peer.polite ? "rollback" : "ignore";
}

/** Allow a brief disconnect to heal without restarting ICE or extending an existing deadline. */
export function iceRecovery(state: string, waiting: boolean) {
  if (state === "failed") return "restart";
  if (state === "connected" || state === "completed") return "cancel";
  if (state === "disconnected" && !waiting) return "schedule";
  return "keep";
}

/** Recheck on timeout or when signaling comes back. */
export const needsIceRestart = (state: string) => state === "disconnected" || state === "failed";
