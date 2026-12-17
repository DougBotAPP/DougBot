import { and, type Database, eq, schema } from "@dougbot/db";

const { homeWidgets, homeWidgetRoutines } = schema;

/**
 * A connector being disconnected or marked to reconnect pauses every Douggy Widget routine that reads it and marks
 * the widget "Conector desconectado" while keeping the last snapshot visible until the app is reconnected.
 */
export async function pauseWidgetsForDisconnectedConnection(
  db: Database,
  orgId: string,
  connectionId: string,
): Promise<number> {
  const rows = await db.select().from(homeWidgets).where(eq(homeWidgets.orgId, orgId));
  const affected = rows.filter((row) => {
    const spec = row.spec as { connector?: { id?: string; app?: string } | null } | null;
    const manifest = row.manifest as { uses?: Array<{ connectorId?: string }> } | null;
    return (
      spec?.connector?.id === connectionId || (manifest?.uses ?? []).some((use) => use.connectorId === connectionId)
    );
  });
  if (affected.length === 0) return 0;
  const now = new Date();
  for (const row of affected) {
    const spec = row.spec as { connector?: { app?: string } | null } | null;
    const app = spec?.connector?.app || "app";
    await db
      .update(homeWidgets)
      .set({
        status: "failed",
        failureCode: "connector_disconnected",
        failureDetail: `Conector desconectado: ${app}`,
        updatedAt: now,
      })
      .where(and(eq(homeWidgets.orgId, orgId), eq(homeWidgets.id, row.id)));
    await db
      .update(homeWidgetRoutines)
      .set({
        pausedReason: "connector_disconnected",
        nextRunAt: null,
        lastStatus: "failed",
        lastFailureCode: "connector_disconnected",
        updatedAt: now,
      })
      .where(eq(homeWidgetRoutines.widgetId, row.id));
  }
  return affected.length;
}
