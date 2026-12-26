import type {
  MeetingInteractiveRequest,
  MeetingMediaReason,
  MeetingMediaState,
  MeetingMediaStatus,
} from "../../packages/adapters/src/meeting";
import type { SessionBuffer } from "./buffer";
import type { BrowserHandle } from "./chrome";
import type { MeetingPlatformDriver } from "./drivers/types";

export const MEDIA = {
  version: 2,
  microphone: true,
  screen: true,
  screenAudio: true,
  maxWidth: 1280,
  maxHeight: 720,
  maxFps: 10,
} as const;
type Channel = "speech" | "screen";
interface Item {
  channel: Channel;
  epoch: string;
  id: string;
  text?: string;
  audio: boolean;
  active: boolean;
  lastFrame: number;
  lastPcm: number;
  frame: number;
  pcm: number;
  sending: Set<string>;
  closing?: Promise<void>;
}
const errors = { 400: "invalid", 409: "stale", 413: "oversized", 415: "unsupported", 429: "backpressure" } as const;
export function mediaError(status: keyof typeof errors) {
  return Response.json({ error: errors[status] }, { status });
}

// Reject oversized decoded rasters before Chrome allocates them, even for tiny compressed payloads.
function validJpeg(bytes: Buffer) {
  if (bytes[0] !== 255 || bytes[1] !== 216) return false;
  for (let i = 2; i + 8 < bytes.length; ) {
    if (bytes[i++] !== 255) return false;
    const marker = bytes[i++]!;
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size > bytes.length) return false;
    if (marker >= 192 && marker <= 194) {
      const height = bytes.readUInt16BE(i + 3);
      const width = bytes.readUInt16BE(i + 5);
      return width > 0 && height > 0 && width <= MEDIA.maxWidth && height <= MEDIA.maxHeight;
    }
    i += size;
  }
  return false;
}

const ACTIVE_MONITOR_MS = 200;
const IDLE_MONITOR_MS = 2_000;

export class MediaController {
  private documentId: string | null = null;
  private lastDocument?: string;
  private items: Partial<Record<Channel, Item>> = {};
  private used = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private observing = false;
  private observeFailures = 0;
  private queued = 0;
  private frames = 0;
  private micEnabled = false;
  private participantSpeaking = false;
  private lastParticipantVoiceAtMs: number | null = null;
  private activeSpeaker: string | null = null;
  private lastSpeech: { id: string; state: MeetingMediaState; reason?: MeetingMediaReason } | null = null;

  constructor(
    private readonly bootId: string,
    public epoch: string,
    private readonly flags: MeetingInteractiveRequest,
    private readonly driver: MeetingPlatformDriver,
    private readonly buffer: SessionBuffer,
    private readonly browser: BrowserHandle,
    private readonly onSpeechStateChange?: (speaking: boolean) => void,
  ) {}

  /** Updates live remote participant speech state (for polite floor-wait and attentive avatar cue). */
  setParticipantActivity(speaking: boolean, speaker?: string | null) {
    const changed = this.participantSpeaking !== speaking;
    this.participantSpeaking = speaking;
    if (speaking) this.lastParticipantVoiceAtMs = performance.now();
    if (speaker !== undefined) this.activeSpeaker = speaker || null;
    if (changed && this.open) {
      void this.call("setPresence", { participantSpeaking: speaking }).catch(() => {});
    }
  }

  /** Smooth local barge-in: fades out Doug's voice in 120 ms, mutes mic, and cancels with reason `barge_in`. */
  async bargeIn() {
    const speech = this.items.speech;
    if (!speech || !speech.active || speech.closing) return false;
    await this.finish(speech, "cancelled", "barge_in", true);
    return true;
  }

  get speaking() {
    return !!this.items.speech;
  }
  get open() {
    return !!this.documentId;
  }
  private monitorDelayMs() {
    return this.items.speech?.active || this.items.screen?.active ? ACTIVE_MONITOR_MS : IDLE_MONITOR_MS;
  }
  private scheduleMonitor(delay = this.monitorDelayMs()) {
    if (!this.open) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.monitor();
    }, delay);
  }
  async enable(regated = false) {
    if (this.open) return;
    const state = await this.driver.observeMedia(this.browser);
    if (!state.documentId || (!regated && this.lastDocument && state.documentId !== this.lastDocument))
      throw new Error("Meeting document changed");
    this.lastDocument = state.documentId;
    this.documentId = state.documentId;
    this.observeFailures = 0;
    this.scheduleMonitor();
  }
  private async monitor() {
    if (this.observing || !this.open) return;
    const epoch = this.epoch;
    this.observing = true;
    const { speech, screen } = this.items;
    const speaking = speech?.active;
    const sharing = screen?.active;
    try {
      const state = await this.driver.observeMedia(this.browser);
      if (epoch !== this.epoch) return;
      this.observeFailures = 0;
      if (state.documentId !== this.documentId) return await this.shutdown("device_lost");
      if (speech === this.items.speech && !speech?.closing) this.micEnabled = state.micEnabled === true;
      if (speaking && speech === this.items.speech) {
        this.queued = state.speechQueuedMs;
        if (!state.micEnabled || speech.id !== state.speechId) await this.finish(speech, "failed", "device_lost");
        else if (state.final && !this.queued) await this.finish(speech, "ended");
        else if (!state.final && !this.queued && performance.now() - speech.lastPcm >= 10_000)
          await this.finish(speech, "failed", "timeout");
      }
      if (sharing && screen === this.items.screen) {
        if (!state.presenting || state.screenId !== screen.id) await this.finish(screen, "failed", "taken_over");
        else if (performance.now() - screen.lastFrame >= 10000) await this.finish(screen, "failed", "timeout");
      }
    } catch {
      if (epoch === this.epoch && ++this.observeFailures >= 3) await this.shutdown("device_lost");
    } finally {
      this.observing = false;
      if (this.open && epoch === this.epoch) this.scheduleMonitor();
    }
  }
  async shutdown(reason: MeetingMediaReason = "gate_closed") {
    if (!this.documentId) {
      await Promise.all(Object.values(this.items).map((item) => item.closing));
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    const stopping = Object.values(this.items).map((item) => this.finish(item, "cancelled", reason));
    this.documentId = null;
    this.epoch = crypto.randomUUID();
    await Promise.all(stopping);
  }
  private event(item: Item, state: MeetingMediaState, reason?: MeetingMediaReason) {
    this.buffer.push({
      kind: "media_state",
      epoch: item.epoch,
      channel: item.channel,
      id: item.id,
      state,
      reason,
      text: item.text,
    });
  }
  private call<T>(method: string, ...args: unknown[]) {
    return this.browser.callOnPage<T>(
      `function(doc,method,args){
      const bus=window.__dougMedia;
      if(!bus || bus.documentId!==doc) throw new Error("document changed");
      return bus[method](...args);
    }`,
      [this.documentId, method, args],
    );
  }
  private finish(item: Item, state: MeetingMediaState, reason?: MeetingMediaReason, fadeOut = false) {
    if (item.closing) return item.closing;
    item.active = false;
    const speech = item.channel === "speech";
    if (speech) this.onSpeechStateChange?.(false);
    item.closing = (async () => {
      if (speech && fadeOut) {
        await this.call("fadeStopSpeech", item.id, 120).catch(() => {});
        await Bun.sleep(130);
      } else {
        await this.call(speech ? "stopSpeech" : "stopScreen", item.id).catch(() => {});
      }
      if (speech) {
        this.queued = 0;
        await this.driver.setMicrophone(this.browser, false).catch(() => {});
        this.micEnabled = false;
      } else await this.driver.stopPresentation(this.browser, item.id).catch(() => {});
      if (this.items[item.channel] === item) delete this.items[item.channel];
      if (speech) this.lastSpeech = { id: item.id, state, ...(reason ? { reason } : {}) };
      this.event(item, state, reason);
      if (this.open && !this.observing) this.scheduleMonitor();
    })();
    return item.closing;
  }
  private async start(channel: Channel, id: string, bytes: Buffer) {
    const key = `${channel}/${id}`;
    if (this.used.has(key)) return mediaError(409);
    let options: Record<string, unknown>;
    try {
      options = JSON.parse(bytes.toString());
    } catch {
      return mediaError(400);
    }
    if (!options || typeof options !== "object" || Array.isArray(options)) return mediaError(400);
    const speech = channel === "speech";
    const {
      width = 1280,
      height = 720,
      fps = 10,
      audio = false,
      replace = false,
      sampleRate = 24000,
      channels = 1,
    } = options;
    if (typeof replace !== "boolean") return mediaError(400);
    const text = speech ? options.text : options.label;
    if (text !== undefined && typeof text !== "string") return mediaError(400);
    if (speech) {
      if (this.items.speech) return mediaError(409);
      if (!this.flags.microphone || sampleRate !== 24000 || channels !== 1) return mediaError(415);
    } else {
      if (this.items.screen && (!replace || !this.items.screen.active || this.items.screen.closing))
        return mediaError(409);
      if (!this.flags.screen || typeof audio !== "boolean" || (audio && !this.flags.screenAudio))
        return mediaError(415);
      if (
        ![width, height, fps].every((x) => typeof x === "number" && Number.isInteger(x) && x >= 1) ||
        Number(width) > 1280 ||
        Number(height) > 720 ||
        Number(fps) > 10
      )
        return mediaError(400);
    }
    const item: Item = {
      epoch: this.epoch,
      channel,
      id,
      text,
      audio: audio === true,
      active: false,
      lastFrame: 0,
      lastPcm: performance.now(),
      frame: -1,
      pcm: -1,
      sending: new Set(),
    };

    // Seamless in-place hot-swap: keep the active WebRTC presentation alive without Stop/Share flicker in Meet/Teams.
    const prevScreen = !speech && replace ? this.items.screen : undefined;
    if (prevScreen?.active && !prevScreen.closing) {
      this.used.add(key);
      try {
        const swapped = await this.call<boolean>("swapScreen", prevScreen.id, id, width, height, fps, audio);
        if (swapped && this.items.screen === prevScreen && !prevScreen.closing) {
          prevScreen.active = false;
          item.active = true;
          item.lastFrame = performance.now();
          this.items.screen = item;
          this.frames = 0;
          this.scheduleMonitor(ACTIVE_MONITOR_MS);
          this.event(prevScreen, "ended");
          this.event(item, "active");
          return Response.json({ ok: true, id }, { status: 202 });
        }
      } catch {}
      // Stream couldn't swap in-place (e.g. presentation was taken over or audio bus absent): cleanly tear down and restart.
      if (this.items.screen === prevScreen) await this.finish(prevScreen, "cancelled").catch(() => {});
      if (this.items.screen) return mediaError(409);
    }

    this.items[channel] = item;
    this.used.add(key);
    this.event(item, "starting");
    try {
      const running = await this.call<boolean>("ensureRunning");
      if (item.closing) return mediaError(409);
      const armed =
        running &&
        (speech
          ? await this.call<boolean>("startSpeech", id, 24000)
          : await this.call<boolean>("armScreen", id, width, height, fps, audio, this.flags.screenAudio));
      if (item.closing) return mediaError(409);
      const active =
        armed &&
        (speech
          ? await this.driver.setMicrophone(this.browser, true)
          : await this.driver.startPresentation(this.browser, id));
      if (item.closing) return mediaError(409);
      if (!active) {
        await this.finish(item, "failed", "denied");
        return mediaError(409);
      }
      item.active = true;
      item.lastFrame = performance.now();
      if (speech) {
        this.micEnabled = true;
        this.onSpeechStateChange?.(true);
      } else this.frames = 0;
      this.scheduleMonitor(ACTIVE_MONITOR_MS);
      this.event(item, "active");
      return Response.json({ ok: true, id, ...(speech ? { queuedMs: 0 } : {}) }, { status: 202 });
    } catch {
      await this.finish(item, "failed", "device_lost");
      return mediaError(409);
    }
  }

  private async push(item: Item, kind: "pcm" | "frame", seq: number, bytes: Buffer, final: boolean) {
    if (!item.active || seq <= item[kind]) return mediaError(409);
    if (item.sending.has(kind)) return mediaError(429);
    if (kind === "frame" ? !validJpeg(bytes) : bytes.length % 2 || (!bytes.length && !final)) return mediaError(400);
    if (kind === "pcm" && item.channel === "screen" && !item.audio) return mediaError(409);
    item.sending.add(kind);
    try {
      const speech = item.channel === "speech";
      const result = await this.call<number | boolean | null>(
        speech ? "pushSpeechPcm" : kind === "frame" ? "pushScreenFrame" : "pushScreenPcm",
        item.id,
        bytes.toString("base64"),
        final,
      );
      if (result === null || result === false || !item.active) return mediaError(409);
      if (result === -1) return mediaError(429);
      item[kind] = seq;
      if (speech) {
        this.queued = Number(result);
        item.lastPcm = performance.now();
      }
      if (kind === "frame") {
        item.lastFrame = performance.now();
        this.frames++;
      }
      return Response.json({ ok: true, id: item.id, acceptedSeq: seq, ...(speech ? { queuedMs: this.queued } : {}) });
    } catch {
      if (kind === "frame") return mediaError(400);
      await this.finish(item, "failed", "device_lost");
      return mediaError(409);
    } finally {
      item.sending.delete(kind);
    }
  }

  async handle(req: Request, url: URL, path: string) {
    if (path === "media" && req.method === "GET") {
      await this.monitor();
      const silenceMs = this.participantSpeaking
        ? 0
        : this.lastParticipantVoiceAtMs !== null
          ? Math.max(0, Math.round(performance.now() - this.lastParticipantVoiceAtMs))
          : null;
      return Response.json({
        epoch: this.epoch,
        capabilities: MEDIA,
        micEnabled: this.micEnabled,
        activeSpeechId: this.items.speech?.id ?? null,
        activeScreenId: this.items.screen?.id ?? null,
        speechQueuedMs: this.queued,
        screenFramesReceived: this.frames,
        participantSpeaking: this.participantSpeaking,
        lastParticipantSpeechMs: silenceMs,
        activeSpeaker: this.activeSpeaker,
        lastSpeech: this.lastSpeech,
      } satisfies MeetingMediaStatus);
    }
    const match = /^(speech|screen)\/([\w-]{1,128})(?:\/(pcm|frame)\/(\d{1,15}))?$/.exec(path);
    if (!match?.[2]) return mediaError(400);
    const channel = match[1] as Channel;
    const id = match[2];
    const kind = match[3] as "pcm" | "frame" | undefined;
    if (channel === "speech" && kind === "frame") return mediaError(400);
    if (url.search && (!kind || !(channel === "speech" ? /^\?final=[01]$/ : /^\?ptsMs=\d{1,15}$/).test(url.search)))
      return mediaError(400);
    const epoch = req.headers.get("x-meeting-epoch");
    if (!this.open || req.headers.get("x-meeting-boot-id") !== this.bootId || epoch !== this.epoch)
      return mediaError(409);
    const item = this.items[channel];
    if (!kind && req.method === "DELETE") {
      if (!item || id !== item.id || item.closing) return mediaError(409);
      await this.finish(item, "cancelled");
      return Response.json({ ok: true });
    }
    if (req.method !== "PUT") return mediaError(400);
    const type = kind === "pcm" ? "application/octet-stream" : kind === "frame" ? "image/jpeg" : "application/json";
    if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== type) return mediaError(415);
    const limit = kind === "pcm" ? 16384 : kind === "frame" ? 262144 : 2048;
    if (Number(req.headers.get("content-length")) > limit) return mediaError(413);
    // The worker's HTTP server enforces a 256 KiB ceiling even on chunked requests.
    const bytes = Buffer.from(await req.bytes());
    if (bytes.length > limit) return mediaError(413);
    if (epoch !== this.epoch || !this.open) return mediaError(409);
    if (!kind) return this.start(channel, id, bytes);
    if (!item || id !== item.id || this.items[channel] !== item) return mediaError(409);
    return this.push(item, kind, Number(match[4]), bytes, url.searchParams.get("final") === "1");
  }
}
