import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

// Unified "Fale com o Doug" bar across web, desktop, and mobile: idle agent chats keep the quiet recording
// microphone right beside the tactile lime live-voice waveform button at the end of the composer bar; typing text,
// attaching files, or recording swaps cleanly without shifting layout, while human-only callable chats keep the handset.
test("the conversation's header keeps human calls while agent live voice sits in the composer bar", () => {
  const chat = read("features/chat/ChatScreen.tsx");
  expect(chat).toContain("liveVoice={controls.liveVoice ? liveVoice : null}");
  expect(chat).toContain("...(!controls.liveVoice && controls.callable");
  expect(chat).not.toMatch(/icon: "waveform" as const,\s*sf: "waveform" as const,\s*label: liveVoice\.label,/);
  expect(chat).not.toMatch(/icon: "handset" as const,\s*sf: "phone" as const,\s*label: liveVoice\.label/);
  // The same waveform glyph the live-voice button wears in every shape.
  expect(read("ui/icons.data.ts")).toContain('waveform: [p("M5 10v4M9 7v10M13 4v16M17 8v8M21 11v2")]');
  expect(chat).toContain("controls.liveVoice");
  expect(chat).toContain("controls.callable");
});

test("empty agent composer renders mic beside tactile lime liveVoice waveform", () => {
  const chat = read("features/chat/ChatScreen.tsx");
  const composer = read("ui/Composer.tsx");
  // Idle agent composer passes liveVoice (waveform); dictation mic is ghost beside it (`!composer.liveVoice`),
  // lighting up green when held/locked/ready or in non-liveVoice chats without pending files.
  expect(chat).toContain("green: !composer.sendEmpty && !composer.liveVoice");
  expect(composer).toContain("liveVoice?: { label: string; onPress: () => void } | null;");
  expect(composer).toContain("const showMic = Boolean(mic) && (dictating || (!typed && !sendPop.popping));");
  expect(composer).toContain(
    "const showLiveVoice = Boolean(liveVoice) && !button && !mediaButton && !dictating && !holding;",
  );
  const micAt = composer.indexOf(
    "{showMic ? <View style={[styles.micBox, simple && styles.simpleButton]}>{mic}</View> : null}",
  );
  const liveAt = composer.indexOf('<GreenCircleButton label={liveVoice.label} icon="waveform"');
  const sendAt = composer.indexOf("<SendButton");
  expect(micAt).toBeGreaterThan(-1);
  expect(liveAt).toBeGreaterThan(micAt);
  expect(sendAt).toBeGreaterThan(liveAt);
  // With both liveVoice and voice messages unavailable on a callable chat, show the voice-off mic hint.
  expect(chat.replace(/\s+/g, " ")).toContain(
    "{...(!controls.liveVoice && controls.callable && !voiceOn ? { voiceOff: voiceOffHint } : {})}",
  );
  expect(composer).toContain("<Icon name={icon} size={20} color={look.ink} />");
  const hint = read("features/chat/useLiveVoiceButton.ts");
  expect(hint).toContain('onPress: () => Alert.alert(t("voice.settings.noEngine"))');
});

test("at rest the microphone is green only where it is asked to be", () => {
  const dictation = read("features/voice/useDictation.tsx");
  expect(dictation).toContain("fill={held || locked || ready || sending || atRestGreen ? green : null}");
  expect(dictation).toContain("green: atRestGreen = false");
});

test("the green microphone is the field's solid circle, with no per-side rim or clip, held and grown too", () => {
  const dictation = read("features/voice/useDictation.tsx");
  const key = dictation.slice(dictation.indexOf("function MicKey("), dictation.indexOf("export function LockPill("));
  expect(key).toContain(
    "style={[styles.button, fill ? { backgroundColor: fill.solid } : null, simple && styles.simpleButton, style]}",
  );
  expect(key).not.toContain("glassBox(");
  expect(key).not.toContain("<GlassFill");
  expect(dictation).toContain(
    'button: { width: BUTTON, height: BUTTON, borderRadius: BUTTON / 2, borderCurve: "circular" },',
  );
});

test("when files are attached without typed text, the microphone stays available beside Send and uploads them with the audio", () => {
  const composer = read("ui/Composer.tsx");
  const chat = read("features/chat/ChatScreen.tsx");
  const dictation = read("features/voice/useDictation.tsx");
  const row = read("features/chat/MessageRow.tsx");

  // Mic stays rendered when !typed (even if sendEmpty / button is true), and SendButton exits without layout lag.
  expect(composer).toContain("const showMic = Boolean(mic) && (dictating || (!typed && !sendPop.popping));");
  expect(composer).toContain("instantExit={showMic}");

  // ChatScreen uploads pending files and passes artifacts + replyTo into useDictation -> queueVoice.
  expect(chat).toContain("prepareVoiceSend");
  expect(chat).toContain("hasAttachments: Boolean(composer.sendEmpty)");
  expect(chat).toContain("prepareSend: prepareVoiceSend");
  expect(dictation).toContain("artifacts: prepared.artifacts");
  expect(dictation).toContain("replyTo: prepared.replyTo");
  // Failed file upload keeps the recording ready so the user can retry or delete it.
  expect(dictation).toContain('setPhase("ready")');

  // Own voice message without typed text renders its attached files under the voice player.
  expect(row).toContain("{(choiceReply || body || player || media) && files.length > 0 ? (");
});

test("while an agent works, the microphone stays beside the stop button: one voice message after another", () => {
  const composer = read("ui/Composer.tsx");
  // Stop mode used to hide the microphone, so a second recording couldn't start while the first one's run went on.
  expect(composer).not.toMatch(/const showMic = [^;]*stopMode/);
  expect(composer).toContain("const mediaButton = media && !has && !dictating && !stopMode ? media : null;");
  const micAt = composer.indexOf(
    "{showMic ? <View style={[styles.micBox, simple && styles.simpleButton]}>{mic}</View> : null}",
  );
  const sendAt = composer.indexOf("<SendButton");
  expect(micAt).toBeGreaterThan(-1);
  expect(sendAt).toBeGreaterThan(micAt);
});
