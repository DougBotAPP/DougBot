import type { ComputerDevice } from "@dougbot/client";
import type { AudienceIcon } from "@dougbot/client/lib/devices";

/**
 * Whose a computer reads as: a workspace one nobody owns, or one an admin marked as the workspace's, shows the
 * workspace (who connected it goes on its page).
 */
export const ownerOf = (d: ComputerDevice) =>
  d.belongsToWorkspace || d.machineKind === "managed" ? null : d.ownerUserId;

export const AUDIENCE_ICON: Record<"everyone" | "people" | "owner", AudienceIcon> = {
  everyone: "audienceEveryone",
  people: "audiencePeople",
  owner: "audienceOwner",
};

/** A computer's system as a mark id: Macs, Windows PCs, and every other system as Linux. */
export const osMark = (os: string) => {
  const v = os.toLowerCase();
  if (v === "darwin" || v.startsWith("mac")) return "apple" as const;
  if (v.startsWith("win")) return "windows" as const;
  if (v.startsWith("ubuntu")) return "ubuntu" as const;
  return "linux" as const;
};
