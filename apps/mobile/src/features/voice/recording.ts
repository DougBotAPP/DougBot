import {
  getRecordingPermissionsAsync,
  type RecordingOptions,
  RecordingPresets,
  requestRecordingPermissionsAsync,
} from "expo-audio";
import { File } from "expo-file-system";
import type { TFunction } from "i18next";
import { Alert, Linking } from "react-native";

/** Speech, small: one channel, levels on for the wave. */
export const RECORDING: RecordingOptions = {
  ...RecordingPresets.HIGH_QUALITY,
  sampleRate: 22_050,
  numberOfChannels: 1,
  bitRate: 48_000,
  isMeteringEnabled: true,
};

/** Whether the microphone may open, asking the first time; blocked for good, the way to the phone's settings. */
export async function askMicrophone(t: TFunction): Promise<{ granted: boolean; askedNow: boolean }> {
  const known = await getRecordingPermissionsAsync();
  if (known.granted) return { granted: true, askedNow: false };
  const answer = known.canAskAgain ? await requestRecordingPermissionsAsync() : known;
  if (!answer.granted && !answer.canAskAgain) {
    Alert.alert(t("voice.micBlocked"), t("voice.micBlockedHint"), [
      { text: t("voice.notNow"), style: "cancel" },
      { text: t("voice.openSettings"), onPress: () => void Linking.openSettings() },
    ]);
  }
  return { granted: answer.granted, askedNow: true };
}

/** A recording nobody keeps leaves the phone. */
export const removeFile = (uri: string | null) => {
  if (!uri) return;
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {}
};
