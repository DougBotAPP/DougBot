import type { BlockChange, useBlockValues } from "@dougbot/client";
import type { BlockViewPart, StudioVoter } from "@dougbot/ui/blocks/spec";
import { lazy, Suspense } from "react";

export type StudioValues = ReturnType<typeof useBlockValues>;

export interface StudioSayContext {
  say: (key: string, text: string) => void;
  said: ReadonlySet<string>;
  busy: boolean;
}

const loadStudioParts = () => import("./StudioPartsBody");
const LazyScheduleGridPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ScheduleGridPartBody })));
const LazyArtReviewPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ArtReviewPartBody })));
const LazyAdPreviewPart = lazy(() => loadStudioParts().then((m) => ({ default: m.AdPreviewPartBody })));
const LazyChannelDraftPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ChannelDraftPartBody })));
const LazyMeetingActionsPart = lazy(() => loadStudioParts().then((m) => ({ default: m.MeetingActionsPartBody })));
const LazyScopeBuilderPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ScopeBuilderPartBody })));
const LazyComparePart = lazy(() => loadStudioParts().then((m) => ({ default: m.ComparePartBody })));
const LazyChecklistPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ChecklistPartBody })));
const LazyReferencesPart = lazy(() => loadStudioParts().then((m) => ({ default: m.ReferencesPartBody })));

/** Stacked micro-avatars showing teammate picks/votes on collaborative studio cards. */
export function VoterStack({ voters }: { voters: StudioVoter[] }) {
  if (voters.length === 0) return null;
  return (
    <span className="sb-voters" title={voters.map((v) => v.name).join(", ")}>
      {voters.slice(0, 4).map((v) => (
        <span key={v.id} className="sb-voter" title={v.name}>
          {v.initials}
        </span>
      ))}
    </span>
  );
}

/** Subtle attribution pill showing who changed a collaborative control last. */
export function ChangeNote({ change }: { change: BlockChange | undefined }) {
  if (!change?.name) return null;
  return <span className="sb-change-note">{change.name}</span>;
}

type ScheduleGridPartProps = {
  part: Extract<BlockViewPart, { kind: "schedule_grid" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ScheduleGridPart(props: ScheduleGridPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyScheduleGridPart {...props} />
    </Suspense>
  );
}

type ArtReviewPartProps = {
  part: Extract<BlockViewPart, { kind: "art_review" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ArtReviewPart(props: ArtReviewPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyArtReviewPart {...props} />
    </Suspense>
  );
}

type AdPreviewPartProps = { part: Extract<BlockViewPart, { kind: "ad_preview" }> };

export function AdPreviewPart(props: AdPreviewPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyAdPreviewPart {...props} />
    </Suspense>
  );
}

type ChannelDraftPartProps = {
  part: Extract<BlockViewPart, { kind: "channel_draft" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ChannelDraftPart(props: ChannelDraftPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyChannelDraftPart {...props} />
    </Suspense>
  );
}

type MeetingActionsPartProps = {
  part: Extract<BlockViewPart, { kind: "meeting_actions" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function MeetingActionsPart(props: MeetingActionsPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyMeetingActionsPart {...props} />
    </Suspense>
  );
}

type ScopeBuilderPartProps = {
  part: Extract<BlockViewPart, { kind: "scope_builder" }>;
  values: StudioValues;
};

export function ScopeBuilderPart(props: ScopeBuilderPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyScopeBuilderPart {...props} />
    </Suspense>
  );
}

type ComparePartProps = {
  part: Extract<BlockViewPart, { kind: "compare" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ComparePart(props: ComparePartProps) {
  return (
    <Suspense fallback={null}>
      <LazyComparePart {...props} />
    </Suspense>
  );
}

type ChecklistPartProps = {
  part: Extract<BlockViewPart, { kind: "checklist" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ChecklistPart(props: ChecklistPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyChecklistPart {...props} />
    </Suspense>
  );
}

type ReferencesPartProps = {
  part: Extract<BlockViewPart, { kind: "references" }>;
  values: StudioValues;
  speak: StudioSayContext;
};

export function ReferencesPart(props: ReferencesPartProps) {
  return (
    <Suspense fallback={null}>
      <LazyReferencesPart {...props} />
    </Suspense>
  );
}
