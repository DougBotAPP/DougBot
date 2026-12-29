/**
 * A run's wait on a signature request (docs/adr/doug-0171-draw-to-sign.md), kept apart from `requests.ts` so the
 * waits and the run hold can name it without importing the tools, the cards and the files (an import cycle).
 */

export const SIGNATURE_WAIT_PREFIX = "signature:";

/** A run's wait on a signature request: `signature:<request id>`. */
export const signatureWaitId = (requestId: string) => `${SIGNATURE_WAIT_PREFIX}${requestId}`;

export const isSignatureWaitId = (id: string | null | undefined) =>
  typeof id === "string" && id.startsWith(SIGNATURE_WAIT_PREFIX);
