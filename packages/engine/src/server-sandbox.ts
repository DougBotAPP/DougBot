import type { SandboxLauncher } from "@dougbot/adapters";
import type { Database } from "@dougbot/db";
import { issueManagedMachine, listMachineRequests } from "./machine-provisioning";

/**
 * A workspace's computer that this server starts itself (`MACHINE_PROVISIONING=server`,
 * docs/adr/doug-0068-agent-as-cli-session.md, addendum 2026-11-27), so the CLI engine works for a workspace with no
 * computer of its own. The same requests as `external` (every active workspace without a ready computer, oldest
 * first): for each, the workspace's managed computer and a single-use code (`issueManagedMachine`), and a runner
 * started on this host with it (`SandboxLauncher`). Its first hello makes the computer ready
 * (`onManagedMachineHello`), as for any provisioned computer. A runner already started and still running is left
 * alone; one that failed to pair, or exited, is started again on the next tick with a new code.
 */
const PROVISION_CONCURRENCY = 8;

export async function provisionServerSandboxes(
  deps: { db: Database; launcher: SandboxLauncher; now?: () => Date },
  limit = 20,
): Promise<{ started: string[] }> {
  const page = await listMachineRequests(deps.db, "server", { limit });
  const pending = page.requests.filter((request) => !deps.launcher.running(request.orgId));
  if (pending.length === 0) return { started: [] };
  const issueDeps = { db: deps.db, ...(deps.now ? { now: deps.now } : {}) };
  const results = new Array<string | null>(pending.length).fill(null);
  let next = 0;
  const workerCount = Math.min(PROVISION_CONCURRENCY, pending.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < pending.length) {
        const i = next++;
        const request = pending[i]!;
        if (deps.launcher.running(request.orgId)) continue;
        const issued = await issueManagedMachine(issueDeps, request.orgId).catch(() => null);
        if (!issued) continue;
        await deps.launcher.launch({ orgId: request.orgId, enrollCode: issued.enrollCode });
        results[i] = request.orgId;
      }
    }),
  );
  return { started: results.filter((id): id is string => id !== null) };
}
