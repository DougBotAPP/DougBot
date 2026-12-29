import { compareUtc } from "@dougbot/ui/session-roots";
import type { Message } from "../api/types";

/*
 * An agent's options among the files its reply offers (three covers, two versions): which one it would use
 * (`meta.pick`, written by the engine's `suggest_file`, packages/engine/src/file-pick.ts), whether the offer is still
 * open, and how many of them its proof of delivery says were saved (docs/adr/doug-0040-proof-on-delivery.md).
 */

/**
 * Whether an agent's reply offers its files as options: only when it marked the one it would use (`suggest_file`,
 * `meta.pick`) among two or more it carries. Several files alone are a delivery (a video and its high-quality copy, a
 * contact sheet), never a choice: reading every reply with two files as one put "Usar a 1ª" under deliveries.
 */
export function offersOptions(meta: Message["meta"] | null | undefined): boolean {
  const files = meta?.artifacts;
  const pick = pickOf(meta);
  if (!pick || !Array.isArray(files) || files.length < 2) return false;
  let marked = false,
    other = false;
  for (const file of files) {
    if (file?.id === pick) marked = true;
    else if (typeof file?.id === "string" && file.id) other = true;
    if (marked && other) return true;
  }
  return false;
}

/**
 * The conversation's open offer: the newest agent message that offers its files as options (`offersOptions`) that no person has answered since. Only
 * it shows "Usar a 1ª" and "Mudar algo": an older offer was answered.
 */
export function openPickOf(messages: readonly Pick<Message, "id" | "author" | "meta" | "createdAt">[]): string | null {
  // A later position wins equal timestamps, matching the stable sort used by the timeline.
  let best: (typeof messages)[number] | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as (typeof messages)[number];
    if (best && compareUtc(m.createdAt, best.createdAt) <= 0) continue;
    if (m.author.type === "person" || (m.author.type === "agent" && offersOptions(m.meta))) best = m;
  }
  return best?.author.type === "agent" ? best.id : null;
}

/** The file an agent marked among its options (`meta.pick`); null: the apps take the first one. */
export function pickOf(meta: Message["meta"] | null | undefined): string | null {
  const pick = (meta as { pick?: { artifactId?: unknown } } | null | undefined)?.pick;
  return typeof pick?.artifactId === "string" ? pick.artifactId : null;
}

/** How many of a message's own files its proof says were saved in the Drive: "Salvei as 3 em Arquivos". */
export function savedFilesOf(meta: Message["meta"] | null | undefined): number {
  const files = meta?.artifacts,
    proof = meta?.proof;
  if (!Array.isArray(files) || !Array.isArray(proof)) return 0;
  const saved = new Set<string>();
  for (const p of proof) if (p?.kind === "file" && typeof p.ref === "string" && p.ref) saved.add(p.ref);
  let count = 0;
  for (const f of files) if (saved.delete(f?.id)) count++;
  return count;
}
