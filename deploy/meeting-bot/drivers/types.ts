import type { BrowserHandle } from "../chrome";
import type { ObservedParticipant } from "../gate";

export interface DriverJoinInput {
  meetingUrl: string;
  displayName: string;
  transparencyNotice: string;
  sessionCode: string;
  lobbyTimeoutSec: number;
  useLogoCamera: boolean;
  /** The platform turned this server's guests down a moment ago: one knock tells whether it still does. */
  knockOnce?: boolean;
}

export type DriverFailureCode =
  | "captcha"
  | "bot_blocked"
  | "signin_required"
  | "lobby_timeout"
  | "denied"
  | "chat_closed"
  | "notice_unconfirmed"
  | "chat_lost"
  | "platform_changed"
  | "network";

export interface DriverChatObservation {
  chatReadable: boolean;
  stopRequested: boolean;
}

export interface DriverRoomSnapshot {
  inCall: boolean;
  activeSpeaker: string;
  participants: ObservedParticipant[] | null;
  totalCount: number;
  chat: DriverChatObservation;
}

/** Safe operational failure metadata for logs only (enums and sanitized hostname; never URLs, codes, or speech). */
export interface DriverFailureDetail {
  stage?: string;
  screen?: string;
  host?: string;
}

export interface MeetingPlatformDriver {
  setMicrophone(browser: BrowserHandle, enabled: boolean): Promise<boolean>;
  startPresentation(browser: BrowserHandle, shareId: string): Promise<boolean>;
  stopPresentation(browser: BrowserHandle, shareId: string): Promise<boolean>;
  observeMedia(browser: BrowserHandle): Promise<MediaObservation>;
  readonly platform: "google_meet" | "microsoft_teams" | "fixture";
  joinAndWaitLobby(
    browser: BrowserHandle,
    input: DriverJoinInput,
    onState: (state: "joining" | "in_lobby" | "gating") => void,
    isCancelled: () => boolean,
  ): Promise<{ ok: true } | { ok: false; reason: DriverFailureCode; detail?: DriverFailureDetail }>;
  postAndConfirmNotice(
    browser: BrowserHandle,
    notice: string,
    sessionCode: string,
    opts?: { keepMicOpen?: boolean },
  ): Promise<{ ok: true } | { ok: false; reason: "chat_closed" | "notice_unconfirmed" }>;
  observeRoom(browser: BrowserHandle, sessionCode: string, joinedAtMs: number): Promise<DriverRoomSnapshot>;
  leaveCall(browser: BrowserHandle): Promise<void>;
}

export interface MediaObservation {
  documentId: string;
  speechId: string | null;
  speechQueuedMs: number;
  final: boolean;
  screenId: string | null;
  presenting: boolean;
  micEnabled: boolean | null;
}
