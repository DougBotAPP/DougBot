import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

/** Android's own buttons (modules/talk-entry, docs/adr/doug-0126-talk-from-the-button.md): which are on, and adding them. */
export interface AndroidTalkState {
  /** Samsung's side key opens an app of the list, not a shortcut. */
  samsung: boolean;
  canAddTile: boolean;
  canAddWidget: boolean;
  /** The second entry in the app list. */
  icon: boolean;
  /** Offered as the phone's assistant. */
  assistant: boolean;
}

interface AndroidTalkNative {
  state(): AndroidTalkState;
  addTile(): Promise<"added" | "there" | "no" | "failed">;
  addWidget(): Promise<boolean>;
  setIcon(on: boolean): Promise<void>;
  setAssistant(on: boolean): Promise<void>;
  openAssistantSettings(): Promise<boolean>;
}

/** Null off Android and in a build made before it. */
export const androidTalk =
  Platform.OS === "android" ? requireOptionalNativeModule<AndroidTalkNative>("TalkEntry") : null;
