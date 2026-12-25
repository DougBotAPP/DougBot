export const PROACTIVE_TOPICS = [
  "deadlines",
  "conflicts",
  "replies",
  "commitments",
  "blocked",
  "next",
  "opportunities",
  "ideas",
] as const;
export type ProactiveTopic = (typeof PROACTIVE_TOPICS)[number];

export const PROACTIVE_SOURCES = [
  "tasks",
  "calendar",
  "channels",
  "mail",
  "whatsapp",
  "kanban",
  "drive",
  "portal",
  "routines",
  "approvals",
] as const;
export type ProactiveSource = (typeof PROACTIVE_SOURCES)[number];

export interface ProactivityPrefs {
  enabled: boolean;
  topics: Record<ProactiveTopic, "instant" | "digest" | "off">;
  sources: ProactiveSource[];
  startHour: number;
  endHour: number;
  dailyLimit: number;
  allowUrgent: boolean;
  quietMeetings: boolean;
  learning: boolean;
}

export const DEFAULT_PROACTIVITY: ProactivityPrefs = {
  enabled: true,
  topics: {
    deadlines: "instant",
    conflicts: "instant",
    replies: "instant",
    commitments: "instant",
    blocked: "instant",
    next: "instant",
    opportunities: "instant",
    ideas: "digest",
  },
  sources: [...PROACTIVE_SOURCES],
  startHour: 8,
  endHour: 19,
  dailyLimit: 3,
  allowUrgent: false,
  quietMeetings: true,
  learning: true,
};

export type ProactivityPatch = Partial<ProactivityPrefs> & { resetLearning?: boolean };

export interface Initiative {
  id: string;
  agentId: string;
  agentName: string;
  topic: ProactiveTopic;
  text: string;
  channelId: string | null;
  messageId: string | null;
  status: "open" | "paused" | "snoozed" | "digest";
  until: string | null;
  createdAt: string;
}

export interface InitiativeAction {
  id: string;
  action: "snooze" | "resolve" | "dismiss" | "resume" | "pause" | "accept";
  until?: string;
}

export interface ProactivityView {
  prefs: ProactivityPrefs;
  items: Initiative[];
  stats: {
    sent: number;
    accepted: number;
    dismissed: number;
    ignored: number;
    snoozed: number;
    costUsd: number;
  };
}
