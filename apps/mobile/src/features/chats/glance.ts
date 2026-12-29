/**
 * Início's glance (`HomeGlance`), the pure part: what the editor is on now, and the posts clients sent back.
 */

export interface EditorNow {
  name: string;
  reviewId: string;
  title: string;
  status: "changes" | "in_review" | "approved";
}

/**
 * The editor of the team now: of the videos people sent to Revisão (never mine, never an agent's), the one touched
 * last, and what it says they're on: making changes (changes asked), sent for review, approved. Their first name.
 */
export function editorNow(
  reviews: readonly {
    id: string;
    title: string;
    status: "changes" | "in_review" | "approved" | "archived";
    updatedAt: string;
    sender?: { id: string; name: string } | null;
  }[],
  meId: string | null | undefined,
): EditorNow | null {
  let last: ((typeof reviews)[number] & { status: EditorNow["status"] }) | undefined;
  for (let i = 0; i < reviews.length; i++) {
    const r = reviews[i];
    if (!r?.sender || r.sender.id === meId || r.status === "archived") continue;
    if (!last || r.updatedAt > last.updatedAt) {
      last = r as (typeof reviews)[number] & { status: EditorNow["status"] };
    }
  }
  if (!last) return null;
  const name = last.sender?.name ?? "";
  const space = name.indexOf(" ");
  return {
    name: space > 0 ? name.slice(0, space) : name,
    reviewId: last.id,
    title: last.title,
    status: last.status,
  };
}

/** The posts clients sent back for changes at the portal, in all, and the clients with the most first (three). */
export function portalAdjusting(clients: readonly { client: string; counts: { adjusting?: number } }[]): {
  total: number;
  clients: string[];
} {
  let total = 0;
  let c0 = "";
  let n0 = 0;
  let c1 = "";
  let n1 = 0;
  let c2 = "";
  let n2 = 0;
  for (let i = 0; i < clients.length; i++) {
    const c = clients[i];
    if (!c) continue;
    const n = c.counts.adjusting ?? 0;
    if (!(n > 0)) continue;
    total += n;
    if (n > n0) {
      c2 = c1;
      n2 = n1;
      c1 = c0;
      n1 = n0;
      c0 = c.client;
      n0 = n;
    } else if (n > n1) {
      c2 = c1;
      n2 = n1;
      c1 = c.client;
      n1 = n;
    } else if (n > n2) {
      c2 = c.client;
      n2 = n;
    }
  }
  const top: string[] = [];
  if (n0 > 0) top.push(c0);
  if (n1 > 0) top.push(c1);
  if (n2 > 0) top.push(c2);
  return { total, clients: top };
}

/**
 * Where "Alterações" on Início opens: the one client who asked for changes, on its Quadro (the column of what is
 * being adjusted is there); several, the Portal's list narrowed to them; none, the Portal.
 */
export function adjustmentsHref(clients: readonly { client: string; counts: { adjusting?: number } }[]): string {
  let only: string | undefined;
  for (let i = 0; i < clients.length; i++) {
    const c = clients[i];
    if (!c || !((c.counts.adjusting ?? 0) > 0)) continue;
    if (only !== undefined) return "/portal?alteracoes=1";
    only = c.client;
  }
  return only !== undefined ? `/portal/client/${encodeURIComponent(only)}?tab=board` : "/portal";
}
