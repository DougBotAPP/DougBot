import { afterEach, describe, expect, test } from "bun:test";
import { createLinuxHitWorker, LINUX_HIT_SCRIPT } from "../../electron/main/linux-hit";

const fixture = `
import sys
from types import SimpleNamespace as Record
states = Record(VISIBLE=1, SHOWING=2, ACTIVE=3, ICONIFIED=4)
def element(name, width, children=()):
    node = Record(name=name, active=False, showing=True, role=0, cached=name)
    node.clear_cache_single = lambda: setattr(node, 'cached', node.name)
    node.get_name = lambda: node.cached
    node.get_role = lambda: node.role
    node.get_role_name = lambda: 'button'
    node.get_process_id = lambda: 42
    node.get_component_iface = lambda: node
    node.get_extents = lambda coord: Record(x=0, y=0, width=width, height=60)
    node.get_state_set = lambda: Record(contains=lambda state: state in (1, 2 if node.showing else 0, 3 if node.active else 0))
    node.get_child_count = lambda: len(children)
    node.get_child_at_index = lambda index: children[index]
    node.get_text_iface = lambda: None
    return node

hidden = element('Hidden', 50)
hidden.active = True
hidden.showing = False
back = element('Back', 60, [element('Background', 50)])
button = element('Review', 120)
front = element('Front', 320, [button])
front.active = True
app = element('Calendar', 640, [hidden, back, front])
desktop = element('Desktop', 1024, [app])
atspi = Record(get_desktop=lambda index: desktop, CoordType=Record(SCREEN=0), StateType=states, Role=Record(PASSWORD_TEXT=1))
sys.modules['gi'] = Record(require_version=lambda *args: None)
sys.modules['gi.repository'] = Record(Atspi=atspi)
`;

describe.skipIf(process.platform !== "linux" || !Bun.which("python3"))("Linux pointer worker", () => {
  let worker: ReturnType<typeof createLinuxHitWorker>;

  afterEach(() => worker?.dispose());

  test("the voice target is the process name even when AT-SPI reports the document's script name", async () => {
    worker = createLinuxHitWorker(`${fixture}
import os
front.get_process_id=lambda:os.getpid()
os.readlink=lambda path:"/opt/app/Agenda"
${LINUX_HIT_SCRIPT}`);
    expect(await worker.hit(15, 10, 999999)).toMatchObject({ app: "Calendar", controlApp: "Agenda" });
  });

  test("reads live labels, rejects the overlay and prefers the visible active window to a smaller one", async () => {
    worker = createLinuxHitWorker(`${fixture}
def read_text():
    button.name = 'Renamed'
    return Record(get_character_count=lambda: 4, get_text=lambda start, end: 'Live')
button.get_text_iface = read_text
${LINUX_HIT_SCRIPT}`);
    worker.prepare();
    worker.prepare();
    expect(await worker.hit(20, 25, 99)).toMatchObject({ windowTitle: "Front", label: "Review", text: "Live" });
    expect(await worker.hit(20, 25, 99)).toMatchObject({ windowTitle: "Front", label: "Renamed" });
    expect(await worker.hit(20, 25, 42)).toBeNull();
    expect(await worker.hit(320, 25, 99)).toBeNull();
  });

  test("discards a result if another window takes focus during the read", async () => {
    worker = createLinuxHitWorker(`${fixture}
def change_window():
    front.active = False
    back.active = True
button.get_text_iface = change_window
${LINUX_HIT_SCRIPT}`);
    expect(await worker.hit(20, 25, 99)).toBeNull();
    expect(await worker.hit(20, 25, 99)).toMatchObject({ windowTitle: "Back", label: "Background" });
  });

  test("never reads a password's label or text and does not fall through to a background window", async () => {
    worker = createLinuxHitWorker(`${fixture}
button.role = atspi.Role.PASSWORD_TEXT
button.get_name = button.get_text_iface = lambda: sys.exit(1)
${LINUX_HIT_SCRIPT}`);
    expect(await worker.hit(20, 25, 99)).toBeNull();
    expect(await worker.hit(150, 25, 99)).toMatchObject({ windowTitle: "Front" });
  });

  test("does not queue hits, retires a stalled worker, and cancels pending reads on dispose", async () => {
    worker = createLinuxHitWorker(`
import json, os, sys, time
assert sys.flags.isolated
for line in sys.stdin:
    request, left, top, owner = map(int, line.split())
    if left == 0:
        time.sleep(1)
    print(json.dumps([request, dict(app=str(os.getpid()), rect=dict(x=left, y=top, width=20, height=20))]), flush=True)
`);
    const first = await worker.hit(1, 5, 99);
    expect(first?.app).toBeTruthy();
    const stalled = worker.hit(0, 5, 99);
    expect(await worker.hit(2, 5, 99)).toBeNull();
    expect(await stalled).toBeNull();
    const fresh = await worker.hit(3, 5, 99);
    expect(fresh?.rect.x).toBe(3);
    expect(fresh?.app).not.toBe(first?.app);
    const cancelled = worker.hit(0, 5, 99);
    worker.dispose();
    expect(await cancelled).toBeNull();
    expect((await worker.hit(4, 5, 99))?.rect.x).toBe(4);
  });

  test("rejects mismatched request ids, oversized frames and early worker exits", async () => {
    for (const reply of ['print(\'[0, {"app":"stale","rect":{}}]\', flush=True)', 'print("a" * 70000)', "exit(1)"]) {
      worker = createLinuxHitWorker(`import sys\nsys.stdin.readline()\n${reply}`);
      expect(await worker.hit(1, 1, 99)).toBeNull();
      worker.dispose();
    }
  });
});
