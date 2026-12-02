import InCallManager from "react-native-incall-manager";
import { type CallAudioDriver, type CallRoute, createCallAudio } from "./logic";

/**
 * Where a call's sound goes on the phone (docs/adr/doug-0006-live-voice.md, the phone app): the earpiece, as a phone
 * call ("modo telefone", the default), with the proximity sensor turning the screen off at the ear; or the loudspeaker
 * ("viva voz"). A headset plugged in or paired takes it on its own (`setForceSpeakerphoneOn(null)` sends flag 0,
 * `AudioDevice.NONE` on Android and `AVAudioSessionPortOverrideNone` on iOS, instead of forcing earpiece over Bluetooth
 * or wired headsets). The call's audio session (voice processing, the system's echo cancelling) lasts from `start` to
 * `stop`.
 */

export type { CallAudioDriver, CallRoute };
export { createCallAudio };

const audio = createCallAudio(InCallManager as unknown as CallAudioDriver);

export function startCallAudio(route: CallRoute) {
  audio.start(route);
}

export function setCallRoute(route: CallRoute) {
  audio.setRoute(route);
}

export function stopCallAudio() {
  audio.stop();
}
