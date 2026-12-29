import { type Hold, useAgentHolds, useStopHold } from "@dougbot/client";
import { holdLine } from "@dougbot/client/lib/holds";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedHeader, GroupedList, GroupedRow, IconButton, Sheet, useToast } from "@/ui";
import { chooseAction } from "../settings/parts";
import { useDirectory, useNow } from "../shared/hooks";

/**
 * Mounted only when `holds.length > 0` so `useNow(60_000)` never subscribes or re-renders empty lists.
 */
const KeptRunningRows = memo(function KeptRunningRows({
  agentId,
  holds,
  canStop,
}: {
  agentId: string;
  holds: Hold[];
  canStop: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { orgId } = useOrg();
  const dir = useDirectory();
  const toast = useToast();
  const stop = useStopHold(orgId, agentId);
  const now = useNow(60_000);
  const nowDate = new Date(now);
  const ask = useCallback(
    (hold: Hold) =>
      chooseAction(
        hold.what,
        [
          {
            label: t("agentComputer.kept.stop"),
            destructive: true,
            onPress: () =>
              stop.mutate(hold.id, { onError: () => toast({ title: t("agentComputer.kept.stopFailed"), icon: "x" }) }),
          },
        ],
        t("common.cancel"),
      ),
    [t, stop, toast],
  );
  return (
    <>
      <GroupedHeader>{t("agentComputer.kept.title")}</GroupedHeader>
      <GroupedList>
        {holds.map((hold) => {
          const line = holdLine(t, hold, {
            agent: dir.nameOf({ type: "agent", id: hold.agentId }),
            locale: i18n.language,
            now: nowDate,
          });
          return (
            <GroupedRow
              key={hold.id}
              icon="play"
              label={line.what}
              labelLines={2}
              sub={line.meta}
              subLines={2}
              {...(canStop ? { more: true, onPress: () => ask(hold) } : {})}
            />
          );
        })}
      </GroupedList>
    </>
  );
});

/** "Mantido rodando" and its rows: on the agent's profile, under its computer's picture, and in the computer's sheet. */
export const KeptRunningList = memo(function KeptRunningList({ agentId }: { agentId: string }) {
  const { orgId } = useOrg();
  const q = useAgentHolds(orgId, agentId);
  const holds = q.data?.holds;
  if (!holds || holds.length === 0) return null;
  return <KeptRunningRows agentId={agentId} holds={holds} canStop={q.data?.canStop === true} />;
});

/** On the computer's full screen, beside its header: the same list in a sheet. Nothing while there is none. */
export const KeptRunningButton = memo(function KeptRunningButton({ agentId }: { agentId: string }) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const q = useAgentHolds(orgId, agentId);
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(false);
  const openRef = useRef(false);
  const count = q.data?.holds.length ?? 0;
  useEffect(() => {
    if (count === 0) {
      openRef.current = false;
      setOpen(false);
      setShown(false);
    }
  }, [count]);
  const openSheet = useCallback(() => {
    openRef.current = true;
    setShown(true);
    setOpen(true);
  }, []);
  const closeSheet = useCallback(() => {
    openRef.current = false;
    setOpen(false);
  }, []);
  const hideSheet = useCallback(() => {
    if (!openRef.current) setShown(false);
  }, []);
  if (count === 0) return null;
  return (
    <>
      <IconButton icon="play" plate label={t("agentComputer.kept.count", { count })} onPress={openSheet} />
      {shown ? (
        <Sheet open={open} onClose={closeSheet} onGone={hideSheet}>
          <KeptRunningList agentId={agentId} />
        </Sheet>
      ) : null}
    </>
  );
});
