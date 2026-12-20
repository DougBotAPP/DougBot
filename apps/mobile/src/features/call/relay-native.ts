import { requireOptionalNativeModule } from "expo";
import { PermissionsAndroid, Platform } from "react-native";
import type { VoiceRelayNative } from "./leg-relay";

/**
 * The app's native full-duplex PCM16 relay module (`apps/mobile/modules/voice-relay`), for the house
 * voice and Gemini Live (docs/adr/doug-0036-house-voice.md, docs/adr/doug-0157-gemini-live-voice.md).
 * Null on the web or in a dev client compiled before this module existed; callers fall back to WebRTC.
 */

const native = Platform.OS === "web" ? null : requireOptionalNativeModule<VoiceRelayNative>("VoiceRelay");

/** Whether this build carries the native PCM16 relay module (Gemini Live & house voice). */
export const relaySupported = () => native !== null;

/** The native module, or null when absent. */
export const voiceRelayNative = () => native;

/** Ensures microphone permission on Android before opening the native AudioRecord capture. */
export async function ensureRelayMicPermission(): Promise<boolean> {
  if (Platform.OS !== "android") return true;
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
  return result === PermissionsAndroid.RESULTS.GRANTED;
}
