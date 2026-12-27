import { useAiLimits, useComputerSetup, useHouseAway, useMachineOutages, useServerUpdating } from "@dougbot/client";
import { setupPending, setupView } from "@dougbot/client/lib/computer";
import { can } from "@dougbot/client/lib/permissions";
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { JevCourtesyBanner } from "@/components/ai/JevCourtesyBanner";
import { Arrival } from "@/components/arrival/Arrival";
import { FeedbackHost } from "@/components/arrival/FeedbackDialog";
import { MacAppOutdatedBanner } from "@/components/MacAppOutdated";
import { PushOpens } from "@/components/NotificationOpen";
import { useOrg } from "@/components/org-context";
import { ServerOutdatedBanner } from "@/components/ServerOutdated";
import { useDirectory } from "@/hooks/useDirectory";
import { useFollowPickedAgent } from "@/hooks/useFollowPickedAgent";
import { island } from "@/lib/island";
import { STORAGE_KEYS, sessionStore } from "@/lib/storage";
import { useCapture } from "@/meetings/useCapture";

const LazyAiLimitNotices = lazy(() =>
  import("@/components/AiLimitNotices").then((m) => ({ default: m.AiLimitNotices })),
);
const LazyHouseTextsNotice = lazy(() =>
  import("@/components/HouseTexts").then((m) => ({ default: m.HouseTextsNotice })),
);
const LazyOutageNotices = lazy(() => import("@/components/MachineOutages").then((m) => ({ default: m.OutageNotices })));
const LazyNoticeIsland = lazy(() => import("@/components/NoticeIsland").then((m) => ({ default: m.NoticeIsland })));
const LazyHoldBanner = lazy(() => import("@/components/Standing").then((m) => ({ default: m.HoldBanner })));
const LazyUpdatingBanner = lazy(() => import("@/components/Standing").then((m) => ({ default: m.UpdatingBanner })));
const LazyComputerSetupNotice = lazy(() =>
  import("@/components/WorkspaceComputer").then((m) => ({ default: m.ComputerSetupNotice })),
);
const LazyCaptureBar = lazy(() => import("@/meetings/CaptureBar").then((m) => ({ default: m.CaptureBar })));

function CaptureBarGate() {
  const capture = useCapture();
  const [ever, setEver] = useState(false);
  useEffect(() => {
    if (capture) setEver(true);
  }, [capture]);
  if (!capture && !ever) return null;
  return (
    <Suspense fallback={null}>
      <LazyCaptureBar />
    </Suspense>
  );
}

function UpdatingBannerGate() {
  if (!useServerUpdating()) return null;
  return (
    <Suspense fallback={null}>
      <LazyUpdatingBanner />
    </Suspense>
  );
}

function HoldBannerGate() {
  const { org } = useOrg();
  const held = org.standing?.state === "hold";
  useEffect(() => {
    if (!held) sessionStore.remove(`${STORAGE_KEYS.paidReturn}.${org.id}`);
  }, [held, org.id]);
  if (!held) return null;
  return (
    <Suspense fallback={null}>
      <LazyHoldBanner />
    </Suspense>
  );
}

function ComputerSetupNoticeGate() {
  const { org } = useOrg();
  const setup = useComputerSetup(org.id);
  const view = setupView(setup.data, setup.dataUpdatedAt);
  if (!setupPending(view)) return null;
  return (
    <Suspense fallback={null}>
      <LazyComputerSetupNotice />
    </Suspense>
  );
}

function HouseTextsNoticeGate() {
  const { i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const asks = can(org, "manage_agents") && dir.agents.some((a) => a.houseInstructions);
  const { away } = useHouseAway(org.id, i18n.language, asks);
  if (!away) return null;
  return (
    <Suspense fallback={null}>
      <LazyHouseTextsNotice />
    </Suspense>
  );
}

function OutageNoticesGate() {
  const { org } = useOrg();
  const manage = can(org, "manage_agents");
  const outages = useMachineOutages(org.id);
  if (!manage || !outages.data?.outages.length) return null;
  return (
    <Suspense fallback={null}>
      <LazyOutageNotices />
    </Suspense>
  );
}

function AiLimitNoticesGate() {
  const { org } = useOrg();
  const limits = useAiLimits(org.id);
  if (!limits.data?.alerts.length) return null;
  return (
    <Suspense fallback={null}>
      <LazyAiLimitNotices />
    </Suspense>
  );
}

function NoticeIslandGate() {
  const snap = useSyncExternalStore(island.subscribe, island.get, island.get);
  const [ever, setEver] = useState(false);
  useEffect(() => {
    if (snap.items.length > 0) setEver(true);
  }, [snap.items.length]);
  // Persistent live region in <body> so screen readers announce the first notice arrival while keeping NoticeIsland lazy.
  const emptyLiveRegion = createPortal(<span className="ac-visually-hidden" role="status" />, document.body);
  if (snap.items.length === 0 && !ever) return emptyLiveRegion;
  return (
    <Suspense fallback={emptyLiveRegion}>
      <LazyNoticeIsland />
    </Suspense>
  );
}

/** Secondary workspace status banners mounted lazily after first paint. */
export function ShellTopBanners() {
  return (
    <>
      <CaptureBarGate />
      <UpdatingBannerGate />
      <ServerOutdatedBanner />
      <MacAppOutdatedBanner />
      <JevCourtesyBanner />
      <HoldBannerGate />
      <ComputerSetupNoticeGate />
      <HouseTextsNoticeGate />
      <OutageNoticesGate />
      <AiLimitNoticesGate />
    </>
  );
}

/** Non-critical push/notice/arrival/feedback hosts mounted inside `DetailsHost` after first paint. */
export function ShellWorkOverlays({ focused }: { focused: boolean }) {
  const { org } = useOrg();
  // An agent picked as the app icon follows its name and look in its workspace (ADR 0179).
  useFollowPickedAgent(org.id);
  return (
    <>
      <PushOpens />
      {/* What reaches me while I'm here, at the top of the work area (ADR 0071 §9). */}
      {!focused && <NoticeIslandGate />}
      <Arrival />
      <FeedbackHost />
    </>
  );
}
