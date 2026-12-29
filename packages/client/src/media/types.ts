/** Media generation from the workspace's credit wallet (ADR doug-0011): what the Mídia page reads. */

import {
  type MediaGenKind,
  type MediaModel,
  type MediaPack,
  type MediaRef,
  type MediaRequest,
  mediaPrice,
} from "@dougbot/tokens/media";

export {
  type MediaGenKind,
  type MediaModeEntry,
  type MediaModel,
  type MediaPack,
  type MediaPrice,
  type MediaRef,
  type MediaRefKind,
  type MediaRefPrice,
  type MediaRequestMode as MediaServiceMode,
  mediaPrice,
  mediaRefsExtra,
} from "@dougbot/tokens/media";

export interface MediaOverview {
  balance: number;
  models: MediaModel[];
  packs: MediaPack[];
  /** Who manages billing may top the wallet up. */
  canTopUp: boolean;
}

export interface MediaGenerationView {
  id: string;
  kind: MediaGenKind;
  model: string;
  prompt: string;
  options: { quality?: string; aspect?: string; seconds?: number; audio?: boolean };
  credits: number;
  status: "running" | "succeeded" | "failed";
  error: string | null;
  userId: string | null;
  agentId: string | null;
  /** The Drive file it became. */
  artifactId: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MediaGenerateInput extends MediaRequest {
  /** This click's id: a retried request doesn't pay twice. */
  clientId: string;
}

/** What a price asks: a generation without its id, the words optional. */
export type MediaQuoteInput = Omit<MediaGenerateInput, "clientId" | "prompt"> & { prompt?: string };

export interface MediaTopup {
  id: string;
  pack: string;
  amountBrl: number;
  credits: number;
  status: "pending" | "approved" | "rejected";
  createdAt: string;
  approvedAt: string | null;
}

export interface MediaApi {
  overview(orgId: string): Promise<MediaOverview>;
  generations(orgId: string, mine: boolean): Promise<MediaGenerationView[]>;
  generation(orgId: string, id: string): Promise<MediaGenerationView>;
  uploadRef(orgId: string, file: File | Blob): Promise<MediaRef>;
  /** A Drive file the person may read (a generation of the workspace) as a reference, without the round trip. */
  driveRef(orgId: string, artifactId: string): Promise<MediaRef & { name: string }>;
  /** The price from the server, the service's quote when a reference video is in it. */
  quote(orgId: string, input: MediaQuoteInput): Promise<number | null>;
  generate(orgId: string, input: MediaGenerateInput): Promise<{ generation: MediaGenerationView; balance: number }>;
  /** `returnTo`: the page of this workspace the checkout comes back to (`/org/{orgId}/…`); else the Mídia page. */
  topup(orgId: string, pack: string, returnTo?: string): Promise<{ topup: MediaTopup; checkoutUrl: string }>;
  topupStatus(orgId: string, id: string): Promise<{ topup: MediaTopup; balance: number }>;
}

/**
 * What a model's line in a picker says besides its name (the Zim Studio's): new or not, what it's best at, and its
 * price at its own defaults (a video's for its default length). Each app puts it in its words.
 */
export function mediaModelFacts(model: MediaModel): {
  isNew: boolean;
  bestFor: string | null;
  price: number | null;
  seconds: number | null;
} {
  return {
    isNew: model.isNew === true,
    bestFor: model.bestFor?.trim() || null,
    price: mediaPrice(model, {}),
    seconds: model.kind === "video" ? (model.durations?.default ?? 5) : null,
  };
}
