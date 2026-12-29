/** Who may point their agents at a device. Only the people mode reads the two independent sets of grants. */
export interface DeviceAudience {
  mode: "everyone" | "people" | "owner";
  userIds: string[];
  roleIds: string[];
}

function includesAll(from: string[], to: string[]) {
  if (from === to || !to.length) return true;
  // Small pickers are cheaper to scan than to index. Bound the number of linear searches.
  if (to.length <= 16) {
    for (const id of to) if (!from.includes(id)) return false;
    return true;
  }
  const allowed = new Set(from);
  return to.every((id) => allowed.has(id));
}

/** Admins may only narrow someone else's personal device. Compare rules, not effective workspace ownership. */
export function narrowsAudience(from: DeviceAudience, to: DeviceAudience): boolean {
  if (to.mode === "owner" || from.mode === "everyone") return true;
  if (to.mode === "everyone" || from.mode === "owner") return false;
  return includesAll(from.userIds, to.userIds) && includesAll(from.roleIds, to.roleIds);
}

export const sameAudience = (a: DeviceAudience, b: DeviceAudience) =>
  a.mode === b.mode && (a.mode !== "people" || (narrowsAudience(a, b) && narrowsAudience(b, a)));
