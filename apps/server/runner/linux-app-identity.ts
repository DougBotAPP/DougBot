import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { APPS_LIMITS } from "@dougbot/adapters/machine-protocol";
import type { ControlTarget } from "@dougbot/adapters/runner-control";
import { navigationButton } from "@dougbot/adapters/voice-navigation";
import { spawn } from "./spawn";

const IDLE_MS = Math.max(30_000, APPS_LIMITS.pointMs);

const script = `
import hashlib, json, os, sys, time
from gi.repository import Gio, GLib

accessible = "org.a11y.atspi.Accessible"
visible = 1 << 30
iconified = 1 << 15
defunct = 1 << 6
name_variant = GLib.Variant("(ss)", (accessible, "Name"))

def call(connection, name, path, interface, method, args=None):
    return connection.call_sync(name, path, interface, method, args, None, Gio.DBusCallFlags.NONE, 80, None).unpack()

session = Gio.bus_get_sync(Gio.BusType.SESSION)
address = call(session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus", "GetAddress")[0]
bus = Gio.DBusConnection.new_for_address_sync(address, Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
bus_guid = bus.get_guid()

def label(name, path):
    return call(bus, name, path, "org.freedesktop.DBus.Properties", "Get", name_variant)[0]

def probe(request):
    name, window, title, app, controls, click, cue = request
    rect = None
    pid = call(bus, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetConnectionUnixProcessID", GLib.Variant("(s)", (name,)))[0]
    if os.path.basename(os.readlink("/proc/%d/exe" % pid)) != app:
        return None
    if call(bus, name, window, accessible, "GetRoleName")[0] not in ("frame", "dialog", "window"):
        return None
    flags = call(bus, name, window, accessible, "GetState")[0][0]
    if not flags & visible or flags & (iconified | defunct) or label(name, window) != title:
        return None
    if not controls:
        return [bus_guid, pid, []]
    deadline = time.monotonic() + 0.045
    paths = {(): window}
    found = []
    for indices, expected, kind in controls:
        if time.monotonic() > deadline:
            break
        key = ()
        path = window
        try:
            for index in indices:
                key += (index,)
                if key not in paths:
                    owner, child = call(bus, name, path, accessible, "GetChildAtIndex", GLib.Variant("(i)", (index,)))[0]
                    if owner != name:
                        return None
                    paths[key] = child
                path = paths[key]
            role = call(bus, name, path, accessible, "GetRoleName")[0]
            roles = ("text", "entry") if kind == "textfield" else ("push button", "button")
            if role in roles and hashlib.sha256(label(name, path).encode()).hexdigest() == expected:
                found.append(path)
            else:
                found.append(None)
        except Exception:
            found.append(None)
    if click is None and cue and len(found) == 1 and found[0]:
        try:
            rect = call(bus, name, found[0], "org.a11y.atspi.Component", "GetExtents", GLib.Variant("(u)", (0,)))[0]
        except Exception:
            pass
    if click is not None:
        # Only the single object captured at read time can receive this action.
        # Check the bus, process, path, live name, role and state before DoAction.
        if len(found) != 1 or not found[0] or controls[0][2] != "button" or click != [bus_guid, pid, found[0]]:
            return None
        path = found[0]
        action = "org.a11y.atspi.Action"
        first = GLib.Variant("(i)", (0,))
        if call(bus, name, path, action, "GetName", first)[0] != "click":
            return None
        required = visible | (1 << 25) | (1 << 24) | (1 << 8)  # showing, sensitive, enabled
        state = call(bus, name, path, accessible, "GetState")[0][0]
        if state & required != required or state & defunct:
            return None
        # Recheck a previewed button before acting. Never use its
        # geometry to choose the click target.
        if cue:
            try:
                rect = bus.call_sync(name, path, "org.a11y.atspi.Component", "GetExtents", GLib.Variant("(u)", (0,)), None, Gio.DBusCallFlags.NONE, 80 if isinstance(cue, list) else 8, None).unpack()[0]
            except Exception:
                pass
        if isinstance(cue, list) and (not rect or [int((2*rect[i]+rect[i+2]+1)//2) for i in range(2)] != cue):
            return None
        flags = call(bus, name, window, accessible, "GetState")[0][0]
        if not flags & (1 << 1) or flags & (iconified | defunct) or label(name, window) != title:
            return None
        if hashlib.sha256(label(name, path).encode()).hexdigest() != controls[0][1]:
            return None
        if not call(bus, name, path, action, "DoAction", first)[0]:
            return None
    return [bus_guid, pid, found, rect]

for line in sys.stdin:
    try:
        result = probe(json.loads(line))
    except Exception:
        result = None
    print(json.dumps(result), flush=True)
`;

type Window = { id: string; title: string };
type Control = { navigation?: true; path: number[]; digest: string; ref: string; role: "button" | "textfield" };
export type NativeIdentity = Omit<Control, "ref"> & { key: string };
export function controlFrame(rect: unknown): ControlTarget | undefined {
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isSafeInteger)) return;
  const [x, y, width, height] = rect;
  if (Math.abs(x) > 100000 || Math.abs(y) > 100000 || width <= 0 || height <= 0 || width > 4096 || height > 2048)
    return;
  return { x: Math.round(x + width / 2), y: Math.round(y + height / 2), width, height };
}
export interface NativeProbe {
  frame?: ControlTarget;
  windowKey?: string;
  controls: Map<string, NativeIdentity>;
}

const MAX_DIGEST_CACHE = 512;
const digestCache = new Map<string, string>();
function nameDigest(name: string): string {
  const cached = digestCache.get(name);
  if (cached !== undefined) return cached;
  const digest = createHash("sha256").update(name).digest("hex");
  if (digestCache.size >= MAX_DIGEST_CACHE) {
    const oldest = digestCache.keys().next().value;
    if (oldest !== undefined) digestCache.delete(oldest);
  }
  digestCache.set(name, digest);
  return digest;
}

export function nativeControls(tree: unknown, refPaths?: ReadonlyMap<string, readonly number[]>, buttonLookup = false) {
  const buttons: Control[] = [];
  const pendingFields: { path: number[]; name: string; ref: string }[] = [];
  const currentPath: number[] = [];
  let remaining = 128;
  function walk(value: unknown) {
    if (!value || typeof value !== "object" || currentPath.length > 10 || --remaining < 0 || buttons.length >= 24)
      return;
    const node = value as Record<string, unknown>;
    const isButton = node.role === "button";
    const isField = !isButton && node.role === "textfield" && pendingFields.length < 24 - buttons.length;
    if (
      (isButton || isField) &&
      typeof node.name === "string" &&
      node.name.length <= 120 &&
      typeof node.ref_id === "string"
    ) {
      const exact = refPaths?.get(node.ref_id);
      const controlPath = exact && exact.length <= 10 ? [...exact] : currentPath.slice();
      if (isButton) {
        buttons.push({
          ...(buttonLookup &&
          exact &&
          exact.length > 0 &&
          exact.length <= 10 &&
          navigationButton(node.name) &&
          Array.isArray(node.available_actions) &&
          node.available_actions.includes("Click")
            ? { navigation: true as const }
            : {}),
          path: controlPath,
          role: "button",
          digest: nameDigest(node.name),
          ref: node.ref_id,
        });
      } else {
        pendingFields.push({ path: controlPath, name: node.name, ref: node.ref_id });
      }
    }
    if (Array.isArray(node.children)) {
      for (let index = 0; index < node.children.length && remaining > 0 && buttons.length < 24; index++) {
        currentPath.push(index);
        walk(node.children[index]);
        currentPath.pop();
      }
    }
  }
  walk(tree);
  const fieldCount = Math.min(pendingFields.length, 24 - buttons.length);
  for (let i = 0; i < fieldCount; i++) {
    const field = pendingFields[i] as { path: number[]; name: string; ref: string };
    buttons.push({
      path: field.path,
      role: "textfield",
      digest: nameDigest(field.name),
      ref: field.ref,
    });
  }
  return buttons;
}

export class LinuxAppIdentity {
  private child?: ChildProcess;
  private pending?: (line?: string) => void;
  private tail: Promise<void> = Promise.resolve();
  private idle?: ReturnType<typeof setTimeout>;
  private retryAt = 0;

  constructor(private readonly env: NodeJS.ProcessEnv) {}

  dispose() {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = undefined;
    this.pending?.();
    child?.kill("SIGKILL");
  }

  private schedule() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.dispose(), IDLE_MS);
    this.idle.unref();
  }

  prepare() {
    if (
      this.child ||
      this.retryAt > performance.now() ||
      !this.env.DBUS_SESSION_BUS_ADDRESS ||
      !existsSync("/usr/bin/python3")
    )
      return;
    try {
      const { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME } = this.env;
      const child = spawn("/usr/bin/python3", ["-I", "-c", script], {
        env: { DBUS_SESSION_BUS_ADDRESS, XDG_RUNTIME_DIR, HOME, LANG: "C.UTF-8" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      this.child = child;
      const stop = () => {
        if (this.child !== child) return;
        this.retryAt = performance.now() + 5000;
        this.dispose();
      };
      const events = child as unknown as EventEmitter;
      events.once("exit", stop);
      events.once("error", stop);
      child.stdin.on("error", stop);
      child.stdout.on("error", stop);
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (this.child !== child) return;
        buffer += chunk;
        if (!this.pending || buffer.length > 16384) return stop();
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        if (newline !== buffer.length - 1) return stop();
        this.pending(buffer);
        buffer = "";
      });
      this.schedule();
    } catch {
      this.dispose();
    }
  }

  async read(app: string, window: Window, controls: Control[], signal: AbortSignal) {
    if (!controls.length) return new Map<string, NativeIdentity>();
    return (await this.probe(app, window, controls, signal)).controls;
  }

  probe(app: string, window: Window, controls: Control[], signal: AbortSignal, geometry = false) {
    return this.request(app, window, controls, signal, undefined, geometry);
  }

  async clickNavigation(
    app: string,
    window: Window,
    identity: NativeIdentity,
    ref: string,
    signal: AbortSignal,
    current: () => boolean,
    onClick?: (target?: ControlTarget) => void,
    aimed?: ControlTarget,
  ) {
    if (!identity.navigation || identity.role !== "button") return false;
    const result = await this.request(app, window, [{ ...identity, ref }], signal, {
      key: identity.key,
      current,
      cue: aimed ? [aimed.x, aimed.y] : !!onClick,
    });
    if (result.controls.get(ref)?.key !== identity.key) return false;
    onClick?.(result.frame);
    return true;
  }

  private async request(
    app: string,
    window: Window,
    controls: Control[],
    signal: AbortSignal,
    click?: { key: string; current: () => boolean; cue: boolean | number[] },
    geometry = false,
  ): Promise<NativeProbe> {
    const empty = (): NativeProbe => ({ controls: new Map() });
    const match = /^w-(\d+\.\d+)-org-a11y-atspi-accessible-(\d+)$/.exec(window.id);
    if (!match || window.title.length > 1024 || signal.aborted) return empty();
    const run = async (): Promise<NativeProbe> => {
      if (signal.aborted || (click && !click.current())) return empty();
      this.prepare();
      const child = this.child;
      if (!child?.stdin || this.pending) return empty();
      const windowPath = `/org/a11y/atspi/accessible/${match[2]}`;
      const payload = JSON.stringify([
        `:${match[1]}`,
        windowPath,
        window.title,
        app,
        controls.map((control) => [control.path, control.digest, control.role]),
        click ? JSON.parse(click.key) : null,
        click?.cue ?? geometry,
      ]);
      const line = await new Promise<string | undefined>((resolve) => {
        const stop = () => this.dispose();
        const timer = setTimeout(stop, 200);
        signal.addEventListener("abort", stop, { once: true });
        this.pending = (reply) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          this.pending = undefined;
          if (this.child === child) this.schedule();
          resolve(reply);
        };
        try {
          child.stdin?.write(`${payload}\n`);
        } catch {
          stop();
        }
      });
      if (!line) return empty();
      const result = new Map<string, NativeIdentity>();
      try {
        const parsed = JSON.parse(line);
        if (!Array.isArray(parsed)) return empty();
        const [guid, pid, paths, rect] = parsed;
        if (typeof guid !== "string" || !guid || !Number.isSafeInteger(pid) || !Array.isArray(paths)) return empty();
        for (const [index, item] of paths.entries()) {
          const control = controls[index];
          if (control && typeof item === "string" && /^\/org\/a11y\/atspi\/accessible\/\d+$/.test(item)) {
            result.set(control.ref, {
              ...(control.navigation ? { navigation: true as const } : {}),
              role: control.role,
              path: control.path,
              digest: control.digest,
              key: JSON.stringify([guid, pid, item]),
            });
          }
        }
        return { windowKey: JSON.stringify([guid, pid, windowPath]), controls: result, frame: controlFrame(rect) };
      } catch {
        return empty();
      }
    };
    const next = this.tail.then(run, run);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
