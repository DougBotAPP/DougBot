import { runningAgents, useAgentStatuses, useNotificationCount } from "@dougbot/client";
import { agoraGlyph } from "@dougbot/client/lib/agora";
import { Button, cx, Icon, PixelSpinner, Popover } from "@dougbot/ui";
import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { WaitMark } from "@/components/RequestCard";
import { colorOf } from "@/components/Sky";
import { useDirectory } from "@/hooks/useDirectory";
import { useStreamsStructural } from "@/realtime/context";
import "./agora.css";

const LazyAgoraList = lazy(() => import("./AgoraPanel").then((m) => ({ default: m.AgoraList })));
const LazyQueueDialog = lazy(() => import("@/components/ComputerQueue").then((m) => ({ default: m.QueueDialog })));

/*
 * Agora (ADR 0128 addendum of 2026-11-14): the whole workspace's work in one place. A 32px button beside "Ir para…" (a
 * 40px tile under ⌘K in the rail, the end of the Mac app's title bar) whose glyph is the state: the task manager's icon
 * at rest, the orbit in the longest-running agent's tones while work runs, the amber wait mark when something waits on
 * you. No count: the bell and "Esperando você" count. Its popover reads the task manager's list only while open (every
 * 3 s): what waits on you, who works, what waits on someone or something else, one line a row, whole in its tip.
 */

/**
 * `below`: its list opens under it (the Mac app's title bar, a phone's drawer), else on its right, clear of the
 * sidebar's agents. `size`: the title bar's buttons'; the sidebar's sizes it as the collapse beside it.
 */
export function AgoraButton({ below = false, size, className }: { below?: boolean; size?: "sm"; className?: string }) {
  const { t } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const statuses = useAgentStatuses(org.id).data;
  const waitingOnMe = useNotificationCount(org.id).data?.waiting ?? 0;
  // A run this tab hears at work, before the agents' list says so.
  const liveKey = useStreamsStructural((st) => [...runningAgents(st)].sort().join());
  const glyph = useMemo(
    () => agoraGlyph(statuses, waitingOnMe, new Set(liveKey ? liveKey.split(",") : [])),
    [statuses, waitingOnMe, liveKey],
  );
  const [open, setOpen] = useState(false);
  // Beside the sidebar it opens past the sidebar's edge, so it covers none of the agents' rows (their counts at the end).
  const button = useRef<HTMLButtonElement>(null);
  const [offset, setOffset] = useState(6);
  const toggle = (next: boolean) => {
    if (next && !below && button.current) {
      const edge = button.current.closest(".sidebar")?.getBoundingClientRect().right;
      if (edge) setOffset(Math.max(6, edge - button.current.getBoundingClientRect().right + 6));
    }
    setOpen(next);
  };
  // The computer whose line a row opened ("Ver fila"), as the task manager opens it.
  const [queue, setQueue] = useState<string | null>(null);
  const tip =
    glyph.mark === "idle"
      ? t("taskManager.empty.title")
      : [
          glyph.working > 0 ? t("agora.working", { count: glyph.working }) : null,
          glyph.waiting > 0 ? t("agora.waiting", { count: glyph.waiting }) : null,
        ]
          .filter(Boolean)
          .join("\n");
  return (
    <>
      <Popover
        open={open}
        onOpenChange={toggle}
        side={below ? "bottom" : "right"}
        align={below ? "end" : "start"}
        sideOffset={offset}
        label={t("agora.label")}
        className="agora"
        trigger={
          <Button
            ref={button}
            variant="ghost"
            size={size}
            iconOnly
            className={cx("agora-btn", className)}
            data-mark={glyph.mark}
            // Someone at work, whatever the mark says first: the sidebar's foot keeps it moving (vidro.css).
            data-working={glyph.working > 0 || undefined}
            aria-label={t("agora.label")}
            // Its state for screen readers off the keys' focus too (the tip says it on hover and focus).
            aria-description={tip.replaceAll("\n", ". ")}
            title={tip}
          >
            {glyph.mark === "you" ? (
              <WaitMark />
            ) : glyph.mark === "working" ? (
              <PixelSpinner size={16} color={glyph.agentId ? colorOf(dir.anyAgent(glyph.agentId)) : undefined} />
            ) : (
              <Icon name="stageProgress" size={16} />
            )}
          </Button>
        }
      >
        {open && (
          <Suspense fallback={<div className="agora__list" aria-busy="true" />}>
            <LazyAgoraList
              onLeave={() => setOpen(false)}
              onQueue={(machineId) => {
                setOpen(false);
                setQueue(machineId);
              }}
            />
          </Suspense>
        )}
      </Popover>
      {queue && (
        <Suspense fallback={null}>
          <LazyQueueDialog
            machineId={queue}
            open
            onOpenChange={(shown) => {
              if (!shown) setQueue(null);
            }}
          />
        </Suspense>
      )}
    </>
  );
}
