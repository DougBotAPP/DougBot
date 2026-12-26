import { Camera, type CameraType, CameraView } from "expo-camera";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import { useVideoPlayer, VideoView } from "expo-video";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, Modal, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { haptics, Icon, PressScale, Text, useReducedMotion, useToast } from "@/ui";
import {
  CAPTURE_VIDEO_MAX_S,
  type CaptureMode,
  type CaptureReference,
  captureClock,
  capturedFile,
  GUIDE_OPACITIES,
  GUIDE_START,
  guidePercent,
  nextGuideOpacity,
} from "./guide";

const SHUTTER = 76;
const ROUND = 44;
/** On the camera's picture everything is light on dark, whatever the app's theme. */
const ON_DARK = "#FFFFFF";
const ON_DARK_MUTED = "rgba(255, 255, 255, 0.72)";
const PLATE = "rgba(0, 0, 0, 0.42)";
const RECORDING = "#FF453A";

/**
 * The conversation's camera with a guide (ADR 0100's addendum of 2026-12-15): to take a photo or a video again with
 * the same framing, the earlier one shows faded over the camera's picture (three steps of fade, hidden with a tap),
 * and the library gives another. The guide is a view laid over the preview: what is taken is only what the camera
 * sees. What it takes goes to the field as a picked file does, through the same path (the screenshot check included).
 */
export function GuidedCamera({
  open,
  reference: initial,
  mode: initialMode,
  onClose,
  onCaptured,
}: {
  open: boolean;
  reference: CaptureReference | null;
  mode: CaptureMode;
  onClose: () => void;
  onCaptured: (file: { uri: string; name: string; type: string }) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const camera = useRef<CameraView>(null);
  const [reference, setReference] = useState<CaptureReference | null>(initial);
  const [shown, setShown] = useState(true);
  const [fade, setFade] = useState<number>(GUIDE_START);
  const [mode, setMode] = useState<CaptureMode>(initialMode);
  const [facing, setFacing] = useState<CameraType>("back");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [mute, setMute] = useState(false);
  const [pendingRecord, setPendingRecord] = useState<{ mute: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const discarding = useRef(false);

  // Each opening starts from what it was handed.
  useEffect(() => {
    if (!open) {
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      setPendingRecord(null);
      return;
    }
    discarding.current = false;
    setReference(initial);
    setShown(true);
    setFade(GUIDE_START);
    setMode(initialMode);
    setReady(false);
    setBusy(false);
    setRecording(false);
    setSeconds(0);
    setMute(false);
    setPendingRecord(null);
  }, [open, initial, initialMode]);
  useEffect(
    () => () => {
      discarding.current = true;
      if (timer.current) clearInterval(timer.current);
    },
    [],
  );

  const close = () => {
    discarding.current = true;
    setPendingRecord(null);
    if (timer.current) clearInterval(timer.current);
    timer.current = null;
    if (recording) camera.current?.stopRecording();
    onClose();
  };
  const done = (uri: string, as: CaptureMode) => {
    if (discarding.current) return;
    haptics.success();
    onCaptured(capturedFile(uri, as));
    onClose();
  };

  const shoot = async () => {
    if (!ready || busy || !camera.current) return;
    setBusy(true);
    haptics.medium();
    try {
      const photo = await camera.current.takePictureAsync({ quality: 0.8 });
      if (photo?.uri && !discarding.current) done(photo.uri, "photo");
    } catch {
      if (!discarding.current) toast({ title: t("captureGuide.failed"), icon: "x" });
    } finally {
      setBusy(false);
    }
  };

  /** Sound needs the microphone: without it the video still records, silent, and the field says how to allow it. */
  const micAllowed = async () => {
    const known = await Camera.getMicrophonePermissionsAsync();
    if (known.granted) return true;
    const answer = known.canAskAgain ? await Camera.requestMicrophonePermissionsAsync() : known;
    if (answer.granted) return true;
    toast({
      title: t("captureGuide.noMic"),
      icon: "micOff",
      action: { label: t("mobile.common.openSettings"), onPress: () => void Linking.openSettings() },
    });
    return false;
  };

  const startRecording = async () => {
    if (!open || !ready || !camera.current || discarding.current || recording) return;
    haptics.medium();
    setRecording(true);
    setSeconds(0);
    const started = Date.now();
    timer.current = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    try {
      const video = await camera.current.recordAsync({ maxDuration: CAPTURE_VIDEO_MAX_S });
      if (video?.uri && !discarding.current) done(video.uri, "video");
    } catch {
      if (!discarding.current) toast({ title: t("captureGuide.failed"), icon: "x" });
    } finally {
      if (timer.current) clearInterval(timer.current);
      timer.current = null;
      setRecording(false);
    }
  };

  // On Android CameraViewModule checks the native `mute` prop before starting recordAsync: wait until React commits
  // the updated `mute` prop before calling recordAsync, or a denied mic fails on the first tap.
  // biome-ignore lint/correctness/useExhaustiveDependencies: startRecording reads fresh refs/state once `mute` commits
  useEffect(() => {
    if (!pendingRecord || mute !== pendingRecord.mute) return;
    setPendingRecord(null);
    void startRecording();
  }, [pendingRecord, mute]);

  const record = async () => {
    if (!ready || !camera.current) return;
    if (recording) {
      camera.current.stopRecording();
      return;
    }
    const withSound = await micAllowed();
    if (!open || discarding.current) return;
    const nextMute = !withSound;
    if (nextMute !== mute) {
      setMute(nextMute);
      setPendingRecord({ mute: nextMute });
      return;
    }
    await startRecording();
  };

  const pickGuide = async () => {
    if (recording) return;
    const res = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images", "videos"], quality: 0.6 });
    const asset = res.canceled ? null : res.assets[0];
    if (!asset) return;
    setReference(asset.type === "video" ? { kind: "video", uri: asset.uri } : { kind: "image", uri: asset.uri });
    setShown(true);
    haptics.light();
  };

  const guideOn = Boolean(reference) && shown;
  const opacity = GUIDE_OPACITIES[fade] ?? GUIDE_OPACITIES[GUIDE_START];

  return (
    <Modal
      visible={open}
      animationType={reduced ? "fade" : "slide"}
      presentationStyle="fullScreen"
      supportedOrientations={["portrait", "landscape"]}
      statusBarTranslucent
      onRequestClose={close}
    >
      <View style={styles.stage}>
        <CameraView
          ref={camera}
          style={StyleSheet.absoluteFill}
          facing={facing}
          mode={mode === "video" ? "video" : "picture"}
          mute={mute}
          animateShutter={!reduced}
          onCameraReady={() => setReady(true)}
          onMountError={() => toast({ title: t("captureGuide.noCamera"), icon: "camera" })}
        />
        {guideOn && reference ? (
          // Over the preview only: the capture never sees it.
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity }]} accessibilityElementsHidden>
            {reference.kind === "video" ? (
              <VideoGuide uri={reference.uri} />
            ) : (
              <Image
                source={
                  reference.headers
                    ? { uri: reference.uri, headers: reference.headers, cacheKey: reference.cacheKey }
                    : reference.uri
                }
                style={StyleSheet.absoluteFill}
                contentFit="cover"
                transition={reduced ? 0 : 160}
                onError={() => {
                  setReference(null);
                  toast({ title: t("captureGuide.loadFailed"), icon: "image" });
                }}
              />
            )}
          </View>
        ) : null}

        <View style={[styles.top, { paddingTop: insets.top + 8 }]}>
          <Round label={t("captureGuide.close")} icon="x" onPress={close} />
          {recording ? (
            <View style={styles.clock} accessibilityLiveRegion="polite">
              <View style={styles.dot} />
              <Text variant="subhead" style={styles.onDark}>
                {t("captureGuide.recording", { time: captureClock(seconds) })}
              </Text>
            </View>
          ) : reference ? (
            <View style={styles.guideBar}>
              <PressScale
                to={0.94}
                onPress={() => setShown((s) => !s)}
                accessibilityRole="switch"
                accessibilityState={{ checked: shown }}
                accessibilityLabel={shown ? t("captureGuide.guideOff") : t("captureGuide.guideOn")}
                style={styles.pill}
                contentStyle={styles.pillIn}
              >
                <Icon name={shown ? "eye" : "eyeoff"} size={16} color={ON_DARK} />
                <Text variant="footnote" style={styles.onDark}>
                  {t("captureGuide.guide")}
                </Text>
              </PressScale>
              {shown ? (
                <PressScale
                  to={0.94}
                  onPress={() => {
                    haptics.light();
                    setFade(nextGuideOpacity);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={t("captureGuide.fade", { percent: guidePercent(fade) })}
                  style={styles.pill}
                  contentStyle={styles.pillIn}
                >
                  <Text variant="footnote" style={[styles.onDark, styles.tabular]}>
                    {guidePercent(fade)}
                  </Text>
                </PressScale>
              ) : null}
            </View>
          ) : (
            <View />
          )}
          <View style={styles.spacer} />
        </View>

        {guideOn && !recording ? (
          <View pointerEvents="none" style={styles.hintWrap}>
            <Text variant="footnote" style={[styles.hint, styles.onDarkMuted]}>
              {t("captureGuide.hint")}
            </Text>
          </View>
        ) : null}

        <View style={[styles.bottom, { paddingBottom: insets.bottom + 16 }]}>
          {!recording ? (
            <View style={styles.modes} accessibilityRole="tablist">
              {(["photo", "video"] as const).map((m) => (
                <Pressable
                  key={m}
                  onPress={() => setMode(m)}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: mode === m }}
                  hitSlop={8}
                  style={[styles.mode, mode === m && styles.modeOn]}
                >
                  <Text variant="footnote" style={mode === m ? styles.modeTextOn : styles.onDarkMuted}>
                    {t(m === "photo" ? "captureGuide.photo" : "captureGuide.video")}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}
          <View style={styles.controls}>
            <PressScale
              to={0.92}
              onPress={() => void pickGuide()}
              disabled={recording}
              accessibilityRole="button"
              accessibilityLabel={t("captureGuide.pick")}
              style={[styles.thumb, recording && styles.hidden]}
              contentStyle={styles.center}
            >
              {reference?.kind === "image" ? (
                <Image
                  source={
                    reference.headers
                      ? { uri: reference.uri, headers: reference.headers, cacheKey: reference.cacheKey }
                      : reference.uri
                  }
                  style={StyleSheet.absoluteFill}
                  contentFit="cover"
                />
              ) : (
                <Icon name={reference ? "play" : "photos"} size={20} color={ON_DARK} />
              )}
            </PressScale>
            <PressScale
              to={0.9}
              onPress={() => void (mode === "video" ? record() : shoot())}
              disabled={!ready || busy}
              accessibilityRole="button"
              accessibilityLabel={
                mode === "video"
                  ? recording
                    ? t("captureGuide.stop")
                    : t("captureGuide.record")
                  : t("captureGuide.shoot")
              }
              style={[styles.shutter, !ready && styles.dim]}
              contentStyle={styles.center}
            >
              <View style={mode === "video" ? (recording ? styles.stopMark : styles.recordMark) : styles.photoMark} />
            </PressScale>
            <Round
              label={t("captureGuide.flip")}
              icon="swap"
              onPress={() => setFacing((f) => (f === "back" ? "front" : "back"))}
              disabled={recording}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** A video's guide: its first frame, paused and silent, under the same fade as a picture. */
function VideoGuide({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri, (p) => {
    p.muted = true;
    p.loop = false;
    p.pause();
  });
  return <VideoView player={player} style={StyleSheet.absoluteFill} contentFit="cover" nativeControls={false} />;
}

function Round({
  label,
  icon,
  onPress,
  disabled = false,
}: {
  label: string;
  icon: "x" | "swap";
  onPress: () => void;
  disabled?: boolean;
}) {
  return (
    <PressScale
      to={0.9}
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={6}
      style={[styles.round, disabled && styles.hidden]}
      contentStyle={styles.center}
    >
      <Icon name={icon} size={20} color={ON_DARK} />
    </PressScale>
  );
}

const styles = StyleSheet.create({
  stage: { flex: 1, backgroundColor: "#000000" },
  onDark: { color: ON_DARK },
  onDarkMuted: { color: ON_DARK_MUTED },
  tabular: { fontVariant: ["tabular-nums"] },
  top: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
  },
  spacer: { width: ROUND },
  round: { width: ROUND, height: ROUND, borderRadius: ROUND / 2, backgroundColor: PLATE },
  center: { alignItems: "center", justifyContent: "center" },
  guideBar: { flexDirection: "row", gap: 8 },
  pill: { minHeight: 36, borderRadius: 18, backgroundColor: PLATE },
  pillIn: { minHeight: 36, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14 },
  clock: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    backgroundColor: PLATE,
  },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: RECORDING },
  hintWrap: { position: "absolute", left: 24, right: 24, top: "16%", alignItems: "center" },
  hint: {
    textAlign: "center",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 12,
    backgroundColor: PLATE,
    overflow: "hidden",
  },
  bottom: { position: "absolute", left: 0, right: 0, bottom: 0, alignItems: "center", gap: 16 },
  modes: {
    flexDirection: "row",
    gap: 4,
    padding: 3,
    borderRadius: 18,
    backgroundColor: PLATE,
  },
  mode: {
    minHeight: 30,
    minWidth: 64,
    paddingHorizontal: 12,
    borderRadius: 15,
    alignItems: "center",
    justifyContent: "center",
  },
  modeOn: { backgroundColor: ON_DARK },
  modeTextOn: { color: "#000000", fontWeight: "600" },
  controls: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 32,
  },
  thumb: {
    width: ROUND + 4,
    height: ROUND + 4,
    borderRadius: 12,
    overflow: "hidden",
    backgroundColor: PLATE,
    borderWidth: 2,
    borderColor: ON_DARK,
  },
  shutter: {
    width: SHUTTER,
    height: SHUTTER,
    borderRadius: SHUTTER / 2,
    borderWidth: 4,
    borderColor: ON_DARK,
  },
  photoMark: { width: SHUTTER - 16, height: SHUTTER - 16, borderRadius: (SHUTTER - 16) / 2, backgroundColor: ON_DARK },
  recordMark: {
    width: SHUTTER - 16,
    height: SHUTTER - 16,
    borderRadius: (SHUTTER - 16) / 2,
    backgroundColor: RECORDING,
  },
  stopMark: { width: 28, height: 28, borderRadius: 6, backgroundColor: RECORDING },
  dim: { opacity: 0.5 },
  hidden: { opacity: 0 },
});
