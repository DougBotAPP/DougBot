import type { MachineDisk } from "@dougbot/adapters";

/**
 * What agents read of a connected computer's other disks (docs/adr/doug-0202-the-computers-other-disks.md): where each
 * one is, so a request for a folder names a real path. Never for the workspace's own computer, where nobody can allow
 * one; `null`, an older runner, says nothing.
 */
type Disks = readonly MachineDisk[] | null | undefined;

const within = (disk: string, path: string) => {
  const [d, p] = [disk.toLowerCase().replace(/[\\/]+$/, ""), path.toLowerCase()];
  return p === d || p.startsWith(`${d}/`) || p.startsWith(`${d}\\`);
};

/**
 * `"/Volumes/HD 2" (1863 GB, 340 GB free)`. The free space only where a tool answers (`free`): in the prompt it would
 * change the cached text each time a disk fills a little.
 */
const diskWords = (d: MachineDisk, free = false) =>
  `"${d.path}" (${d.sizeGb} GB${d.readOnly ? ", read-only" : free ? `, ${d.freeGb} GB free` : ""})`;

/** One line for `computer_status` (with `free`) and the right hand's list of a person's computers. */
export const disksLine = (disks: Disks, free = false) =>
  disks?.length
    ? `Other disks there now, besides its system's: ${disks.map((d) => diskWords(d, free)).join(", ")}.`
    : "";

/** An allowed folder as the agent's list shows it: one on a Mac's disk that isn't plugged in now says so. */
export const folderWords = (folder: string, disks: Disks) =>
  disks && /^\/Volumes\//i.test(folder) && !disks.some((d) => within(d.path, folder))
    ? `${folder} (its disk isn't connected now: tell the people)`
    : folder;

/** The disks no folder of the agent's covers whole, for "# Your folders on the computer": what it may ask for. */
export function disksText(disks: Disks, folders: readonly string[]) {
  const rest = (disks ?? []).filter((d) => !folders.some((f) => within(f, d.path)));
  if (rest.length === 0) return "";
  return [
    "Other disks there now, besides its system's:",
    ...rest.map((d) => `- ${diskWords(d)}`),
    "What you look for may be on one of them. When it isn't where you looked, or people speak of another disk, ask for that disk, or the folder on it, with request_folder_access and its path as written here.",
  ].join("\n");
}
