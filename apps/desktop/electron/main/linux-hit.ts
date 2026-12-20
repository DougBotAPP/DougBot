import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import type { ScreenHitTarget } from "./screen-hit";

export const LINUX_HIT_SCRIPT = `
import json, os, sys
try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi
except Exception:
    sys.exit(0)

try:
    from gi.repository import GLib
except ImportError:
    GLib = None

if hasattr(Atspi, "set_timeout"):
    Atspi.set_timeout(80, 0)

def refresh(node):
    if hasattr(node, "clear_cache_single"):
        node.clear_cache_single()
    elif hasattr(node, "clear_cache"):
        node.clear_cache()

def visible_state(node):
    if not hasattr(node, "get_state_set"):
        return False
    states = node.get_state_set()
    state = Atspi.StateType
    if not states.contains(state.VISIBLE) or not states.contains(state.SHOWING) or states.contains(state.ICONIFIED):
        return None
    return states.contains(state.ACTIVE)

def contains(rect, left, top):
    return rect.x <= left < rect.x + rect.width and rect.y <= top < rect.y + rect.height

def window_at(left, top, own_pid):
    desktop = Atspi.get_desktop(0)
    if GLib:
        context = GLib.MainContext.default()
        for iteration in range(32):
            if not context.iteration(False):
                break
    fallback = None
    for app_index in range(min(desktop.get_child_count(), 64)):
        try:
            app = desktop.get_child_at_index(app_index)
            if not app or app.get_process_id() == own_pid:
                continue
            refresh(app)
            name = (app.get_name() or "").strip()
            if not name or "dougbot" in name.lower():
                continue
            for index in range(min(app.get_child_count(), 20)):
                window = app.get_child_at_index(index)
                refresh(window)
                active = visible_state(window)
                if active is None:
                    continue
                component = window.get_component_iface()
                if not component or not contains(component.get_extents(Atspi.CoordType.SCREEN), left, top):
                    continue
                if active:
                    return name, window, active
                if fallback is None:
                    fallback = name, window, active
        except Exception:
            continue
    return fallback

def hit(left, top, own_pid):
    source = window_at(left, top, own_pid)
    if not source:
        return None
    app_name, window = source[:2]
    remaining = 256

    def walk(node, depth):
        nonlocal remaining
        if not node or depth > 14 or not remaining:
            return None
        remaining -= 1
        refresh(node)
        component = node.get_component_iface()
        rect = component.get_extents(Atspi.CoordType.SCREEN) if component else None
        if rect and rect.width > 0 and rect.height > 0 and not contains(rect, left, top):
            return None
        if visible_state(node) is None:
            return None
        role = (node.get_role_name() or "").strip()
        if "password" in role.lower() or (hasattr(node, "get_role") and node.get_role() == Atspi.Role.PASSWORD_TEXT):
            raise ValueError("protected")
        count = node.get_child_count()
        target = None
        if component and count:
            try:
                target = component.get_accessible_at_point(left, top, Atspi.CoordType.SCREEN)
            except Exception:
                pass
            if target and target != node:
                found = walk(target, depth + 1)
                if found:
                    return found
        best = None
        for index in range(min(count, 80)):
            if not remaining:
                break
            child = node.get_child_at_index(index)
            if child != target:
                found = walk(child, depth + 1)
                if found and (not best or found[0] < best[0]):
                    best = found
        if best or not rect or not contains(rect, left, top):
            return best
        label = (node.get_name() or "").strip()
        text = ""
        try:
            interface = node.get_text_iface()
            if interface:
                text = (interface.get_text(0, min(interface.get_character_count(), 4000)) or "").strip()
        except Exception:
            pass
        if label or text:
            return rect.width * rect.height, {
                "role": role[:80] or None, "label": label[:300] or None, "text": (text or label)[:4000],
                "rect": {"x": rect.x, "y": rect.y, "width": rect.width, "height": rect.height},
            }

    found = walk(window, 0)
    if not found:
        return None
    title = (window.get_name() or "").strip()
    if source != window_at(left, top, own_pid):
        return None
    result = dict(found[1], app=app_name[:120], windowTitle=title[:300] or None)
    try:
        pid = int(window.get_process_id())
        executable = os.path.basename(os.readlink(f"/proc/{pid}/exe"))
        if executable and not executable.endswith(" (deleted)"):
            result["controlApp"] = executable
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return result

def query(left, top, own_pid):
    try:
        return hit(left, top, own_pid)
    except Exception:
        return None

if sys.argv[1:] == ["--worker"]:
    for line in sys.stdin:
        request, left, top, own_pid = map(int, line.split())
        print(json.dumps([request, query(left, top, own_pid)]), flush=True)
else:
    result = query(*map(int, sys.argv[1:4]))
    if result:
        print(json.dumps(result))
`;

const HIT_TIMEOUT_MS = 350;
const IDLE_MS = 30_000;
const MAX_REPLY = 64 * 1024;

function launch(script: string) {
  const python = existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
  return spawn(python, ["-I", "-c", script, "--worker"], { stdio: ["pipe", "pipe", "ignore"] });
}

export function createLinuxHitWorker(script = LINUX_HIT_SCRIPT) {
  let worker: ReturnType<typeof launch> | null = null;
  let pending: { id: number; deadline: number; resolve: (hit: ScreenHitTarget | null) => void } | null = null;
  let timer: ReturnType<typeof setTimeout>;
  let sequence = 0;
  let retryAt = 0;

  function dispose() {
    clearTimeout(timer);
    const child = worker;
    worker = null;
    retryAt = 0;
    pending?.resolve(null);
    pending = null;
    child?.kill("SIGKILL");
  }

  function idle() {
    clearTimeout(timer);
    timer = setTimeout(dispose, IDLE_MS);
    timer.unref();
  }

  function prepare() {
    if (worker || performance.now() < retryAt) return;
    try {
      const child = launch(script);
      worker = child;
      idle();
      const fail = () => {
        if (worker !== child) return;
        dispose();
        retryAt = performance.now() + 5000;
      };
      child.once("exit", fail);
      child.once("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      let buffer = "";
      child.stdout.on("data", (chunk: Buffer) => {
        if (worker !== child) return;
        if (!pending || performance.now() >= pending.deadline) return dispose();
        buffer += chunk.toString("utf8");
        if (buffer.length > MAX_REPLY) return fail();
        if (!buffer.includes("\n")) return;
        try {
          const [id, target] = JSON.parse(buffer);
          buffer = "";
          if (id !== pending.id) return fail();
          pending.resolve(target?.app && target.rect ? target : null);
          pending = null;
          idle();
        } catch {
          fail();
        }
      });
    } catch {
      dispose();
      retryAt = performance.now() + 5000;
    }
  }

  async function hit(left: number, top: number, ownPid: number): Promise<ScreenHitTarget | null> {
    if (pending) return null;
    const point = [Math.round(left), Math.round(top), ownPid];
    if (!point.every(Number.isSafeInteger)) return null;
    const deadline = performance.now() + HIT_TIMEOUT_MS;
    prepare();
    const child = worker;
    if (!child) return null;
    return new Promise((resolve) => {
      clearTimeout(timer);
      timer = setTimeout(dispose, deadline - performance.now());
      pending = { id: ++sequence, deadline, resolve };
      try {
        child.stdin.write(`${pending.id} ${point.join(" ")}\n`);
      } catch {
        dispose();
      }
    });
  }

  return { prepare, hit, dispose };
}
