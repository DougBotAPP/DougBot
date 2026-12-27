import { createAudioPlayer, setAudioModeAsync } from "expo-audio";
import { createPlaybackController, type PlayRequest } from "./playback-controller";

export type { PlayRequest };

const controller = createPlaybackController({
  createAudioPlayer,
  configureAudioMode: () =>
    setAudioModeAsync({
      allowsRecording: false,
      playsInSilentMode: true,
      interruptionMode: "doNotMix",
      shouldPlayInBackground: true,
    }),
});

export const subscribePlayback = controller.subscribePlayback;
export const playingId = controller.playingId;
export const startPlayback = controller.startPlayback;
export const stopPlayback = controller.stopPlayback;
export const seekPlayback = controller.seekPlayback;
export const setPlaybackSpeed = controller.setPlaybackSpeed;
