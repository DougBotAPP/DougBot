import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { TalkAsk, TalkConfig } from "./logic";

/**
 * The phone's side of "Falar com o agente" (modules/talk-entry, docs/adr/doug-0126-talk-from-the-button.md). Absent in
 * a build made before it and on the web: every call then does nothing, and no link counts as proved.
 */
interface TalkEntryModule {
  /** Whether a button of this phone made the link with this code. Android: one use, in memory, 60 s. */
  consume(code: string): boolean;
  /** What the buttons, the widgets and the system's pickers show; null: signed out. */
  configure(config: TalkConfig | null): void;
  /** iOS: the press an App Intent left (JSON of `TalkAsk` with `at`), taken once. */
  take?(): string | null;
  /** iOS: an App Intent left a press while the app was open. */
  addListener?(event: "onTalk", listener: () => void): EventSubscription;
  addListener?(event: "onCallAction", listener: (e: { action: string }) => void): EventSubscription;
  /** iOS, with the widget extension: the call as a Live Activity. */
  callStart?(
    name: string,
    color: string,
    startedAt: number,
    state: CallActivityState,
    agentId: string,
    brand: string,
  ): Promise<boolean>;
  callUpdate?(state: CallActivityState): Promise<void>;
  callEnd?(): Promise<void>;
}

export interface CallActivityState {
  line: string;
  phase: string;
  muted: boolean;
}

const quietly = (run: () => Promise<unknown> | undefined) => {
  try {
    void run()?.catch(() => undefined);
  } catch {
    // No activity: the call goes on.
  }
};

const native = Platform.OS === "web" ? null : requireOptionalNativeModule<TalkEntryModule>("TalkEntry");

export const talkEntry = {
  /** Whether this build has the buttons at all. */
  available: () => native !== null,
  consume(code: string): boolean {
    try {
      return native?.consume(code) === true;
    } catch {
      return false;
    }
  },
  configure(config: TalkConfig | null): void {
    try {
      native?.configure(config);
    } catch {
      // The buttons keep what they knew.
    }
  },
  take(): { ask: TalkAsk; at: number } | null {
    try {
      const raw = native?.take?.();
      if (!raw) return null;
      const v = JSON.parse(raw) as Record<string, unknown>;
      const text = (key: string) => (typeof v[key] === "string" && v[key] ? { [key]: v[key] as string } : {});
      const mode = v.mode === "voice" || v.mode === "dictate" ? { mode: v.mode as "voice" | "dictate" } : {};
      return {
        ask: { ...text("org"), ...text("agent"), ...text("place"), ...mode },
        at: typeof v.at === "number" ? v.at : Date.now(),
      };
    } catch {
      return null;
    }
  },
  callStart: (
    name: string,
    color: string,
    startedAt: number,
    state: CallActivityState,
    agentId: string,
    brand: string,
  ) => quietly(() => native?.callStart?.(name, color, startedAt, state, agentId, brand)),
  callUpdate: (state: CallActivityState) => quietly(() => native?.callUpdate?.(state)),
  callEnd: () => quietly(() => native?.callEnd?.()),
  onCallAction: (listener: (e: { action: string }) => void) => native?.addListener?.("onCallAction", listener) ?? null,
  onTalk: (listener: () => void) => native?.addListener?.("onTalk", listener) ?? null,
};
