/** Structured minutes and history (docs/adr/doug-0127-meetings-hub.md). */
export type MeetingSummaryTemplateId = "executive" | "sales" | "daily" | "one_on_one";
export type MeetingInsightRange = "7d" | "30d" | "90d";
export type MeetingPlatformId = "google_meet" | "microsoft_teams" | "computer";

export interface MeetingSummaryDecision {
  id: string;
  text: string;
  quoteSeq: number | null;
}

export interface MeetingSummaryActionItem {
  id: string;
  title: string;
  ownerHint: string | null;
  dueHint: string | null;
  quoteSeq: number | null;
  issueId: string | null;
  issueNumber: number | null;
}

export interface MeetingTalkShare {
  speakerName: string;
  segmentCount: number;
  durationMs: number;
  sharePct: number;
}

export interface MeetingStructuredSummary {
  templateId: MeetingSummaryTemplateId;
  generatedAt: string;
  overview: string;
  highlights: { label: string; value: string }[];
  decisions: MeetingSummaryDecision[];
  actionItems: MeetingSummaryActionItem[];
  topics: string[];
  talkShare: MeetingTalkShare[];
}

export type MeetingFollowUpChannel = "email" | "whatsapp";

export interface MeetingFollowUpDraft {
  channel: MeetingFollowUpChannel;
  subject: string | null;
  body: string;
}

export interface MeetingActionProgress {
  sessionId: string;
  itemId: string;
  title: string;
  issueNumber: number;
  assignees: { type: "person" | "agent"; id: string }[];
  status: "todo" | "in_progress" | "in_review" | "done" | "canceled";
  dueDate: string | null;
}

export interface MeetingBriefing {
  taskProgress?: MeetingActionProgress[];
  generatedAt: string;
  relatedSessions: { id: string; title: string; endedAt: string | null; overview: string }[];
  openActionItems: {
    sessionId: string;
    sessionTitle: string;
    itemId: string;
    title: string;
    ownerHint: string | null;
    dueHint: string | null;
  }[];
  recentDecisions: { sessionId: string; sessionTitle: string; text: string }[];
  attendeeCount: number;
}

export interface MeetingHistoryHit {
  sessionId: string;
  sessionTitle: string;
  platform: MeetingPlatformId;
  endedAt: string | null;
  seq: number;
  startMs: number;
  endMs: number;
  speakerName: string;
  excerpt: string;
  score: number;
}

export interface MeetingHistoryCitation {
  index: number;
  sessionId: string;
  sessionTitle: string;
  platform: MeetingPlatformId;
  endedAt: string | null;
  seq: number;
  startMs: number;
  speakerName: string;
  excerpt: string;
}

export interface MeetingHistoryAnswer {
  answer: string;
  mode: "llm" | "extractive" | "empty";
  citations: MeetingHistoryCitation[];
}

export interface MeetingsInsights {
  range: MeetingInsightRange;
  totals: {
    sessionsCount: number;
    totalMinutes: number;
    meetCount: number;
    teamsCount: number;
    decisionsCount: number;
    openActionItemsCount: number;
  };
  topTopics: { topic: string; count: number }[];
  recentDecisions: {
    sessionId: string;
    sessionTitle: string;
    endedAt: string | null;
    id: string;
    text: string;
    quoteSeq: number | null;
  }[];
  openActionItems: {
    sessionId: string;
    sessionTitle: string;
    endedAt: string | null;
    itemId: string;
    title: string;
    ownerHint: string | null;
    dueHint: string | null;
    quoteSeq: number | null;
  }[];
  topSpeakers: { speakerName: string; durationMs: number; sharePct: number; sessionsCount: number }[];
}
