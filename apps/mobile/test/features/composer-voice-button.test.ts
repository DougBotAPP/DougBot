import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "../../src", path), "utf8");

// Reported from the phone: the green button at the end of an empty field looked like "send a voice message" but opened
// live voice, and said "A voz ao vivo ainda não está ligada". Now the green button records a voice message, and live
// voice is in the bar, beside "···", with the waveform it always wore: a handset would read as "call someone".
test("the conversation's bar has live voice's waveform, beside the options, never a handset", () => {
  const chat = read("features/chat/ChatScreen.tsx");
  const live = chat.search(/icon: "waveform" as const,\s*sf: "waveform" as const,\s*label: liveVoice\.label,/);
  const more = chat.indexOf('{ icon: "more" as const, sf: "ellipsis" as const');
  expect(live).toBeGreaterThan(-1);
  expect(more).toBeGreaterThan(live);
  expect(chat).not.toMatch(/icon: "handset" as const,\s*sf: "phone" as const,\s*label: liveVoice\.label/);
  // The same glyph the green button drew for live voice before.
  expect(read("ui/icons.data.ts")).toContain('waveform: [p("M5 10v4M9 7v10M13 4v16M17 8v8M21 11v2")]');
  // Live voice waveform only appears where a reachable agent is in the conversation (never a person DM or thread).
  expect(chat).toContain("...(controls.liveVoice");
  expect(chat).toContain("controls.callable");
});

test("the composer's green button records a voice message, never opens live voice", () => {
  const chat = read("features/chat/ChatScreen.tsx");
  const composer = read("ui/Composer.tsx");
  // Live voice no longer reaches the field.
  expect(chat).not.toContain("voice: liveVoice");
  expect(composer).not.toMatch(/\bvoice\?: \{ label/);
  // The microphone wears the green when nothing is waiting to send; words put only send in its place.
  expect(chat).toContain("green: !composer.sendEmpty");
  expect(composer).toContain(
    "const showMic = Boolean(mic) && (dictating || (!typed && !stopMode && !sendPop.popping));",
  );
  expect(composer).toContain("{showMic ? <View style={styles.micBox}>{mic}</View> : null}");
  // With voice messages off here, the green button is still a microphone, and it says why instead of calling.
  expect(chat).toContain("{...(controls.callable && !voiceOn ? { voiceOff: voiceOffHint } : {})}");
  expect(composer).toContain('<Icon name="mic" size={20} color={look.ink} />');
  const hint = read("features/chat/useLiveVoiceButton.ts");
  expect(hint).toContain('onPress: () => Alert.alert(t("voice.settings.noEngine"))');
});

test("at rest the microphone is green only where it is asked to be", () => {
  const dictation = read("features/voice/useDictation.tsx");
  expect(dictation).toContain("fill={held || locked || ready || sending || atRestGreen ? green : null}");
  expect(dictation).toContain("green: atRestGreen = false");
});

test("when files are attached without typed text, the microphone stays available beside Send and uploads them with the audio", () => {
  const composer = read("ui/Composer.tsx");
  const chat = read("features/chat/ChatScreen.tsx");
  const dictation = read("features/voice/useDictation.tsx");
  const row = read("features/chat/MessageRow.tsx");

  // Mic stays rendered when !typed (even if sendEmpty / button is true), and SendButton exits without layout lag.
  expect(composer).toContain(
    "const showMic = Boolean(mic) && (dictating || (!typed && !stopMode && !sendPop.popping));",
  );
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
