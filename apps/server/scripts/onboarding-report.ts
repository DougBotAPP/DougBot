/** bun run report:onboarding [--days N] — workspace creation cohort, all available history by default. */
import { parseArgs } from "node:util";
import { loadConfig } from "@dougbot/config";
import { createDatabase } from "@dougbot/db";
import { onboardingReport, onboardingTable } from "../../../packages/engine/src/onboarding-report";

const { values } = parseArgs({ options: { days: { type: "string" } } });
const days = values.days === undefined ? undefined : Number(values.days);
const since = days === undefined ? undefined : new Date(Date.now() - days * 86_400_000);
if (days !== undefined && (!Number.isInteger(days) || days < 1 || Number.isNaN(since?.getTime()))) {
  console.error("--days requer um número inteiro positivo de dias.");
  process.exit(2);
}

const database = createDatabase({ url: loadConfig().DATABASE_URL, poolMax: 1 });
try {
  const report = await onboardingReport(database.db, since);
  console.log(days ? `Workspaces criados nos últimos ${days} dias` : "Todos os workspaces");
  console.log(onboardingTable(report));
} finally {
  await database.close();
}
