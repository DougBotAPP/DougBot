import { realpath } from "node:fs/promises";
import path from "node:path";
import type { MachineRequest } from "@dougbot/adapters";

/** `AgentScope.readOnlyFolders`: a person's own project, whose mission works in a copy (docs/adr/doug-0219). */
const asked = (req: Pick<MachineRequest, "agent">): string[] => {
  const folders = req.agent?.readOnlyFolders;
  return Array.isArray(folders)
    ? folders.filter((f): f is string => typeof f === "string" && path.isAbsolute(f) && f.length > 1).slice(0, 20)
    : [];
};

/** The held folders as real paths. */
export const heldFolders = (req: Pick<MachineRequest, "agent">): Promise<string[]> =>
  Promise.all(asked(req).map((f) => realpath(f).catch(() => path.resolve(f))));

/** The held folders in every spelling a command may name them by: as asked, and where they really are. */
export const heldNames = async (req: Pick<MachineRequest, "agent">): Promise<string[]> => [
  ...new Set([...asked(req), ...(await heldFolders(req))]),
];
