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

export interface MeetingParticipantItem {
  id: string | null;
  name: string;
}

export type MeetingAssistantState = "idle" | "listening" | "thinking" | "speaking" | "sharing";
export type MeetingScreenSource = "vm_desktop" | "vm_browser" | "artifact" | "dashboard";

export interface MeetingMediaCapabilitiesInfo {
  version: 2;
  microphone: boolean;
  screen: boolean;
  screenAudio: boolean;
  maxWidth: number;
  maxHeight: number;
  maxFps: number;
}

export interface MeetingScreenShareInfo {
  shareId: string;
  source: MeetingScreenSource;
  label: string;
  artifactId?: string;
  dashboardId?: string;
  startedAt: string;
}

export interface MeetingSegmentItem {
  id: string;
  seq: number;
  kind: "speech" | "assistant" | "gap" | "system";
  speakerName: string;
  speakerConfidence: "high" | "medium" | "low";
  text: string;
  startMs: number;
  endMs: number;
  sttProvider: string | null;
  createdAt: string;
}

export interface MeetingSessionItem {
  id: string;
  orgId: string;
  channelId: string;
  threadId: string | null;
  cardMessageId: string | null;
  transcriptArtifactId: string | null;
  platform: MeetingPlatformId;
  urlLabel: string;
  title: string;
  displayName: string;
  egressMode: "direct" | "fixed_ip";
  speechMode: "local_only" | "chain";
  status: string;
  failureReason: string | null;
  transparencyPostedAt: string | null;
  lastTransparencyAt: string | null;
  participants: MeetingParticipantItem[];
  durationSeconds: number;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  /** The minutes' template and structured minutes (docs/adr/doug-0127-meetings-hub.md, phase 2). */
  templateId?: MeetingSummaryTemplateId;
  summaryJson?: MeetingStructuredSummary | null;
  /** Live interactive assistant controls and state (docs/adr/doug-0238-meeting-live-assistant.md). */
  interactive?: boolean;
  assistantState?: MeetingAssistantState;
  followUpUntil?: string | null;
  mediaCapabilities?: MeetingMediaCapabilitiesInfo | null;
  screenShare?: MeetingScreenShareInfo | null;
  recentSegments?: MeetingSegmentItem[];
}

export interface MeetingSettingsInfo {
  available: boolean;
  workersOnline: number;
  workersBusy: number;
  speechMode: "local_only" | "chain";
  defaultSpeechMode: "local_only" | "chain";
  speechAvailable: boolean;
  localSpeechFirst: boolean;
  egressMode: "direct" | "fixed_ip";
  fixedIpAvailable: boolean;
  platforms: { google_meet: boolean; microsoft_teams: boolean };
  displayName: string;
  useLogoCamera: boolean;
  /**
   * DougBot's own bot for this server's Google Meet calls; null where it isn't offered. `next`: the next one goes
   * through it, so its audio crosses dougbot.app.
   */
  relay: { on: boolean; next: boolean; interactiveNext?: boolean } | null;
  /** Whether the bot answers aloud when called by name and may share a screen (doug-0238). */
  interactive?: boolean;
  voice?: string | null;
  voiceEngine?: "local" | "gpt-live" | "elevenlabs" | "none";
  voicePaidBy?: "own" | "wallet" | "none";
  hasBotAccount?: boolean;
  interactiveAvailable?: boolean;
  interactiveUnavailableReason?: "local_only" | "no_v2_worker" | "no_voice" | null;
  canConfigure: boolean;
}

/** The Meetings hub (docs/adr/doug-0127-meetings-hub.md). */
export type MeetingCalendarProvider = "internal" | "google_calendar" | "microsoft_teams";
export type MeetingAutoJoinMode = "manual" | "ask_before" | "auto_external" | "auto_all";
export type MeetingAutoJoinOverride = "inherit" | "always" | "never";

export interface MeetingAttendeeItem {
  email: string;
  name: string | null;
  responseStatus?: string;
}

export interface UpcomingMeetingItem {
  id: string;
  provider: MeetingCalendarProvider;
  title: string;
  description: string;
  startAt: string;
  endAt: string;
  platform: "google_meet" | "microsoft_teams" | null;
  meetingUrlLabel: string | null;
  hasMeetingUrl: boolean;
  attendees: MeetingAttendeeItem[];
  isPrivate: boolean;
  autoJoinOverride: MeetingAutoJoinOverride;
  autoJoin: { decision: "join" | "ask" | "skip"; reason: string; willAutoJoin: boolean };
  linkedSession: { id: string; status: string; urlLabel: string } | null;
  canEdit: boolean;
  syncedAt: string;
}

export interface MeetingCalendarConnectionItem {
  provider: MeetingCalendarProvider;
  connected: boolean;
  /** Events are read into the agenda. */
  syncable: boolean;
  canSchedule: boolean;
  accountLabel: string | null;
  /** A personal or team connection. Null for DougBot's own calendar. */
  personal: boolean | null;
}

export interface MeetingHubRules {
  followUpDays?: number;
  autoJoinMode: MeetingAutoJoinMode;
  skipPrivate: boolean;
  skipOneOnOne: boolean;
  leadMinutes: number;
  defaultChannelId: string | null;
}

export interface UpcomingMeetingsList {
  meetings: UpcomingMeetingItem[];
  connections: MeetingCalendarConnectionItem[];
  rules: MeetingHubRules;
  bridgeAvailable: boolean;
  syncedAt: string | null;
  syncErrors: { provider: MeetingCalendarProvider; message: string }[];
}

export interface ScheduleMeetingInput {
  title: string;
  description?: string;
  startAt: string;
  endAt?: string;
  durationMinutes?: number;
  attendees?: string[];
  calendar: "internal" | "google_calendar";
  createMeet?: boolean;
  meetingUrl?: string | null;
  /** The IANA zone the time was picked in (the browser's); the calendar keeps the event in it. */
  timeZone?: string;
}

export type ScheduledMeetingPatch = Partial<
  Pick<ScheduleMeetingInput, "title" | "description" | "startAt" | "endAt" | "durationMinutes" | "attendees">
>;

export interface MeetingLibraryItem {
  id: string;
  title: string;
  platform: MeetingPlatformId;
  urlLabel: string;
  status: string;
  failureReason: string | null;
  channelId: string;
  transcriptArtifactId: string | null;
  durationSeconds: number;
  participants: MeetingParticipantItem[];
  segmentCount: number;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
}
