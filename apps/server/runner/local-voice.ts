import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { AgentScope } from "@dougbot/adapters/machine-protocol";
import { type PointRecognizer, pointSpeech } from "@dougbot/adapters/point-speech";
import { navigationButton } from "@dougbot/adapters/voice-navigation";
import type { AppControl } from "./apps";

export function localRecognizer(dir: string) {
  const unix = join(dir, "point.sock");
  const check = () => {
    const parent = lstatSync(dir),
      socket = lstatSync(unix);
    if (
      !parent.isDirectory() ||
      !socket.isSocket() ||
      [parent, socket].some((s) => s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0)
    )
      throw new Error("Private socket required");
  };
  return {
    async ready() {
      check();
      const response = await fetch("http://localhost/health", {
        unix,
        redirect: "error",
        signal: AbortSignal.timeout(600),
      });
      await response.body?.cancel();
      return response.ok;
    },
    async recognize(_org: string, pcm: Uint8Array, signal: AbortSignal) {
      check();
      const response = await fetch("http://localhost/v1/audio/point", {
        unix,
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/octet-stream" },
        body: new Uint8Array(pcm),
        signal: AbortSignal.any([signal, AbortSignal.timeout(950)]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Recognition unavailable");
      }
      const data = (await response.json()) as { text?: unknown };
      return typeof data.text === "string" && data.text.length <= 500 ? data.text.trim() : "";
    },
  };
}

export function localButton(text: string) {
  const m =
    /^(?:(?:doug|please|por favor),? )?(clica|clique|click|aponte|aponta|point)(?: no botão | no | em | para o botão | para | to | on | )(?:the )?([\p{L}]+(?: [\p{L}]+)?)(?: button)?[.!]?$/iu.exec(
      text.trim(),
    );
  if (!m?.[1] || !m[2] || /^(?:(?:doug|please|por favor),? )?(?:clica|clique|click) (?:para|to) /iu.test(text.trim()))
    return;
  const label = m[2].replace(/ button$/i, "");
  if (!navigationButton(label)) return;
  return { label, action: /^c/i.test(m[1]) ? ("click" as const) : ("hover" as const) };
}

const DISABLED_STATES = new Set(["disabled", "invisible", "hidden", "insensitive", "unavailable"]);
const WATCHDOG_MS = 350;
const ASCII_SIMPLE = /^[\x21-\x7e]+(?: [\x21-\x7e]+)*$/;

export function uniqueButton(data: unknown, name: string) {
  const d = data as { complete?: boolean; tree?: unknown };
  if (d?.complete !== true || !d.tree) return;
  const target = name.toLowerCase();
  const todo = [{ node: d.tree, disabled: false }];
  let found: string | undefined;
  while (todo.length) {
    const item = todo.pop();
    if (!item || typeof item.node !== "object" || !item.node) return;
    const n = item.node as Record<string, unknown>;
    const disabled =
      item.disabled ||
      n.disabled === true ||
      n.enabled === false ||
      n.hidden === true ||
      n.visible === false ||
      (Array.isArray(n.states) && n.states.some((s) => DISABLED_STATES.has(String(s).toLowerCase())));
    if (n.role === "button" && typeof n.name === "string") {
      const simple = ASCII_SIMPLE.test(n.name);
      const normalized = simple
        ? n.name.toLowerCase()
        : n.name.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
      if (normalized === target) {
        if (
          disabled ||
          found ||
          typeof n.ref_id !== "string" ||
          !n.ref_id ||
          (simple ? normalized : n.name.normalize("NFC").toLowerCase()) !== target
        )
          return;
        found = n.ref_id;
      }
    }
    if (Array.isArray(n.children)) for (const node of n.children) todo.push({ node, disabled });
  }
  return found;
}

export type VoiceResult = { kind: "click" | "hover" | "failed" | "talk"; text: string };

/** Local user input only. No model or window can supply a ref, command string or coordinates. */
export function localVoice(opts: {
  app: string;
  agent: AgentScope;
  org: string;
  apps: Pick<AppControl, "run" | "warmNavigation">;
  recognize: PointRecognizer;
  allowed: () => boolean;
  report: (result: VoiceResult) => void;
}) {
  let closed = false;
  let current: AbortController | undefined;
  let last: number | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const valid = () => !closed && (last === undefined || performance.now() - last < WATCHDOG_MS) && opts.allowed();
  // Read only the pinned app locally while recognition runs. Until a complete command
  // is accepted there is no label, no cursor preview and no actionable reference.
  function prepare() {
    const job = new AbortController();
    const label = Promise.withResolvers<string | undefined>();
    const lookup = opts.apps
      .run(
        opts.agent,
        {
          command: "snapshot",
          args: ["--app", opts.app, "-i", "--compact"],
          buttonLookup: true,
          buttonName: label.promise,
        },
        job.signal,
      )
      .catch(() => undefined);
    return { job, label, lookup };
  }
  let pending: ReturnType<typeof prepare> | undefined;
  const detector = pointSpeech(
    opts.org,
    async (org, pcm, signal) => {
      if (!valid()) return "";
      const read = prepare();
      pending = read;
      // pointSpeech retires the recognizer just before synchronously handing
      // its accepted transcript to submit. All other retirements cancel the read.
      signal.addEventListener(
        "abort",
        () =>
          queueMicrotask(() => {
            if (current !== read.job) {
              read.label.resolve(undefined);
              read.job.abort();
            }
            if (pending === read) pending = undefined;
          }),
        { once: true },
      );
      return opts.recognize(org, pcm, signal);
    },
    (text) => {
      if (!valid() || !pending) return;
      current?.abort();
      const { job, label, lookup } = pending;
      pending = undefined;
      current = job;
      const alive = () => !job.signal.aborted && valid();
      const button = localButton(text);
      label.resolve(button?.label);

      // submit runs before pointSpeech installs its correction guard.
      queueMicrotask(() => {
        if (alive())
          detector.whenQuiet(() => {
            if (!alive()) return;
            if (!button) {
              opts.report({ kind: "talk", text });
              return;
            }
            const report = (ok: boolean) => {
              if (alive()) opts.report({ kind: ok ? button.action : "failed", text });
            };
            void (async () => {
              const reply = await lookup;
              const ref = reply?.ok ? uniqueButton(reply.data, button.label) : undefined;
              if (!alive()) return;
              if (!ref) return report(false);
              const result = await opts.apps.run(
                opts.agent,
                { command: button.action, args: [ref], localNavigation: alive },
                job.signal,
              );
              report(result.ok);
            })().catch(() => report(false));
          });
      });
      return () => job.abort();
    },
    (text) => localButton(text)?.action === "click",
  );
  if (valid()) opts.apps.warmNavigation();
  detector.listen(true);
  const armWatchdog = (delay: number) => {
    timeout = setTimeout(() => {
      timeout = undefined;
      if (closed || last === undefined) return;
      const remaining = WATCHDOG_MS - (performance.now() - last);
      if (remaining > 0) armWatchdog(Math.ceil(remaining));
      else voice.stop();
    }, delay);
    timeout.unref();
  };
  const voice = {
    push(pcm: Uint8Array) {
      if (!valid() || pcm.byteLength !== 960) {
        this.stop();
        return false;
      }
      last = performance.now();
      if (timeout === undefined) armWatchdog(WATCHDOG_MS);
      detector.push(pcm);
      return true;
    },
    stop() {
      clearTimeout(timeout);
      timeout = undefined;
      closed = true;
      current?.abort();
      detector.reset();
    },
  };
  return voice;
}
