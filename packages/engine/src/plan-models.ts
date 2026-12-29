import { readCapped } from "@dougbot/adapters";
import { CODING_PLANS, type CodingPlan, learnPlanModels, PLAN_IDS, readPlanModels } from "@dougbot/providers/plans";

const LIST_TIMEOUT_MS = 10_000;
/** OpenCode Go's was 36 KB on 2026-11-06. */
const LIST_MAX_BYTES = 2_000_000;

async function readList(url: string, read: typeof fetch): Promise<unknown> {
  try {
    const answer = await read(url, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
    const bytes = answer.ok ? await readCapped(answer, LIST_MAX_BYTES) : null;
    return bytes && JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/**
 * Reads each plan's public list of models (`modelsUrl`) into this process. A list that's down, slow, too big or
 * unreadable changes nothing: the plan goes on with what it last said, or the table.
 */
export async function refreshPlanModels(read: typeof fetch = fetch) {
  const targets = PLAN_IDS.flatMap((id) => {
    const plan: CodingPlan = CODING_PLANS[id];
    return plan.modelsUrl ? [{ id, plan, url: plan.modelsUrl }] : [];
  });
  if (targets.length === 0) return;
  const fetched = await Promise.all(targets.map(({ url }) => readList(url, read)));
  const updates: Partial<Record<string, ReturnType<typeof readPlanModels>>> = {};
  for (let i = 0; i < targets.length; i++) {
    const { id, plan } = targets[i]!;
    updates[id] = readPlanModels(plan, fetched[i]);
  }
  learnPlanModels(updates);
}
