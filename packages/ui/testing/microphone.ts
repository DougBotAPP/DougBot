import type { ComposerVoice } from "../src/components/Composer";

export const composerVoiceLabels = {
  record: "Gravar áudio",
  recording: "Gravando áudio",
  finish: "Concluir gravação",
  attachment: "Mensagem de voz",
  pause: "Pausar",
  resume: "Continuar gravando",
  discard: "Apagar gravação",
  send: "Enviar áudio",
  listen: "Ouvir sua gravação",
  stopListening: "Parar de ouvir",
  player: {
    play: "Ouvir",
    pause: "Pausar",
    seek: "Posição do áudio",
    speed: (speed) => `Velocidade ${speed}×`,
    expired: "Áudio expirado",
    showText: "Ver texto",
    hideText: "Ocultar texto",
    cantPlay: "Não deu para tocar o áudio.",
    retry: "Tentar de novo",
  },
  left: (seconds) => `faltam ${seconds} s`,
  askDiscard: "Apagar o áudio? O texto fica.",
  askDelete: "Apagar",
  askKeep: "Manter",
} satisfies ComposerVoice["labels"];

/**
 * A microphone for tests that record (happy-dom has none): `getUserMedia`, `AudioContext` and `MediaRecorder`, enough
 * for the kit's recorder to record, pause, go on and stop. On `window` and on the globals alike (the DOM's are copies
 * there, `testing/dom.ts`). Returns the way back to what was there.
 */
export function fakeMicrophone(stopTrack = () => {}) {
  class Recorder {
    static isTypeSupported = () => true;
    state: "inactive" | "recording" | "paused" = "inactive";
    mimeType = "audio/webm";
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    start() {
      this.state = "recording";
    }
    pause() {
      this.state = "paused";
    }
    resume() {
      this.state = "recording";
    }
    requestData() {
      this.ondataavailable?.({ data: new Blob(["voice"]) });
    }
    stop() {
      this.requestData();
      this.state = "inactive";
      this.onstop?.();
    }
  }
  class Context {
    currentTime = 0;
    destination = {};
    resume = async () => {};
    close = async () => {};
    // Someone speaking: never the silence a take is dropped for.
    createAnalyser = () => ({ fftSize: 1024, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(0.2) });
    createMediaStreamSource = () => ({ connect: () => {} });
  }
  const devices = { getUserMedia: async () => ({ getTracks: () => [{ stop: stopTrack }] }) };
  const fakes: [object, string, unknown][] = [
    ...[window, globalThis].flatMap((on): [object, string, unknown][] => [
      [on, "MediaRecorder", Recorder],
      [on, "AudioContext", Context],
    ]),
    [navigator, "mediaDevices", devices],
  ];
  const had = fakes.map(([on, name]) => Object.getOwnPropertyDescriptor(on, name));
  for (const [on, name, value] of fakes) Object.defineProperty(on, name, { configurable: true, value });
  return () =>
    fakes.forEach(([on, name], i) => {
      const was = had[i];
      if (was) Object.defineProperty(on, name, was);
      else Reflect.deleteProperty(on, name);
    });
}
