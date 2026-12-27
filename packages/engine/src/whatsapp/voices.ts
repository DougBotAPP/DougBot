import { isRecommendedVoice, type VoiceOutOption } from "@dougbot/adapters";
import { and, eq, schema } from "@dougbot/db";
import { pinnedOwner } from "../organizations";
import type { WhatsAppDeps } from "./accounts";

/**
 * Whose the server's own voices are (docs/adr/doug-0004-whatsapp-bridge.md, addendum 2026-12-16 (2)). The ElevenLabs key
 * is the installation's, so the people cloned in its account are its owner's: they are offered, heard and spoken in
 * only in the workspaces that person owns, or in the only workspace of a server. Any other workspace has the
 * recommended voices and the provider's library. The same on every installation, DougBot's own included.
 */
type VoiceDeps = Pick<WhatsAppDeps, "db" | "voiceOut">;

/** Whether the account's own voices are this workspace's to use. */
export async function ownsServerVoices(deps: Pick<WhatsAppDeps, "db">, orgId: string): Promise<boolean> {
  const orgs = await deps.db.select({ id: schema.organizations.id }).from(schema.organizations).limit(2);
  if (orgs.length === 1) return orgs[0]?.id === orgId;
  const owner = await pinnedOwner(deps.db);
  if (!owner) return false;
  const members = schema.organizationMembers;
  const [owned] = await deps.db
    .select({ id: members.userId })
    .from(members)
    .where(and(eq(members.orgId, orgId), eq(members.userId, owner), eq(members.role, "owner")));
  return owned !== undefined;
}

async function filterVoices(deps: VoiceDeps, orgId: string, owns?: boolean): Promise<VoiceOutOption[]> {
  const all = (await deps.voiceOut?.voices()) ?? [];
  if (!all.some((v) => v.group === "own") || (owns ?? (await ownsServerVoices(deps, orgId)))) return all;
  return all.filter((v) => v.group !== "own");
}

/** The voices this workspace may pick from. Throws when the provider doesn't answer. */
export async function voicesFor(deps: VoiceDeps, orgId: string): Promise<VoiceOutOption[]> {
  return filterVoices(deps, orgId);
}

/**
 * Whether this workspace may speak in `voice`, by its id. One nobody can tell about (a list that didn't come, an id no
 * list has) is refused outside the owner's workspaces: it may be a person's.
 */
export async function mayUseVoice(deps: VoiceDeps, orgId: string, voice: string): Promise<boolean> {
  if (isRecommendedVoice(voice) || (await ownsServerVoices(deps, orgId))) return true;
  const voices = await filterVoices(deps, orgId, false).catch(() => []);
  return voices.some((v) => v.id === voice);
}
