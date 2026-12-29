"""Unit and integration tests for in-memory GdkPixbuf screenshot capture in desktop-helper.py."""

import base64
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import types
import unittest
import unittest.mock

sys.dont_write_bytecode = True
HELPER_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "runner", "desktop-helper.py")
spec = importlib.util.spec_from_file_location("desktop_helper_w24", HELPER_PATH)
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)

FAKE_JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"


class FakeX:
    def __init__(self, screen=(1280, 800)):
        self.screen = list(screen)


def _install_fake_gi(calls, root=object(), pixbuf_fn=None):
    gi_mod = types.ModuleType("gi")
    repo_mod = types.ModuleType("gi.repository")
    gdk_mod = types.ModuleType("gi.repository.Gdk")
    pixbuf_mod = types.ModuleType("gi.repository.GdkPixbuf")

    def require_version(ns, ver):
        calls.append(("require_version", ns, ver))

    def get_default_root_window():
        calls.append(("get_default_root_window",))
        return root

    def pixbuf_get_from_window(win, x, y, w, h_):
        calls.append(("pixbuf_get_from_window", win, x, y, w, h_))
        if pixbuf_fn is not None:
            return pixbuf_fn(win, x, y, w, h_)

        class FakePixbuf:
            def save_to_bufferv(self, fmt, keys, vals):
                calls.append(("save_to_bufferv", fmt, list(keys), list(vals)))
                return True, FAKE_JPEG

        return FakePixbuf()

    gi_mod.require_version = require_version
    gdk_mod.get_default_root_window = get_default_root_window
    gdk_mod.pixbuf_get_from_window = pixbuf_get_from_window
    repo_mod.Gdk = gdk_mod
    repo_mod.GdkPixbuf = pixbuf_mod
    gi_mod.repository = repo_mod
    return {
        "gi": gi_mod,
        "gi.repository": repo_mod,
        "gi.repository.Gdk": gdk_mod,
        "gi.repository.GdkPixbuf": pixbuf_mod,
    }


def _has_real_gdk_and_xvfb():
    if shutil.which("Xvfb") is None:
        return False
    try:
        import gi

        gi.require_version("Gdk", "3.0")
        gi.require_version("GdkPixbuf", "2.0")
        from gi.repository import Gdk, GdkPixbuf  # noqa: F401

        return True
    except Exception:
        return False


class SourceInvariants(unittest.TestCase):
    def test_desktop_helper_stays_strictly_ascii_and_under_128_kib(self):
        with open(HELPER_PATH, "rb") as f:
            raw = f.read()
        self.assertLess(len(raw), 128 * 1024)
        text = raw.decode("ascii")
        self.assertIsNotNone(re.fullmatch(r"[\t\n\x20-\x7e]*", text))


class GdkFastPathTests(unittest.TestCase):
    def test_fullscreen_and_region_capture_use_cached_gdk_without_scrot(self):
        calls = []
        root = object()
        modules = _install_fake_gi(calls, root=root)
        d = h.Desktop()
        d.x = FakeX((1280, 800))
        d.tools = {"xdotool": None, "scrot": None}

        with (
            unittest.mock.patch.dict(sys.modules, modules),
            unittest.mock.patch.object(h.subprocess, "run", side_effect=AssertionError("scrot should not run")),
        ):
            full = d.capture({})
            region = d.capture({"quality": 85, "region": {"x": 1100, "y": -20, "width": 400, "height": 300}})

        self.assertEqual(base64.b64decode(full["jpeg"]), FAKE_JPEG)
        self.assertEqual((full["width"], full["height"], full["region"]), (1280, 800, None))
        self.assertEqual(base64.b64decode(region["jpeg"]), FAKE_JPEG)
        self.assertEqual(region["region"], {"x": 1100, "y": 0, "width": 180, "height": 280})
        self.assertEqual((region["width"], region["height"]), (180, 280))
        self.assertIsNone(d.shots)

        # Gdk setup is cached after the first call.
        self.assertEqual([c for c in calls if c[0] == "get_default_root_window"], [("get_default_root_window",)])
        self.assertIn(("pixbuf_get_from_window", root, 0, 0, 1280, 800), calls)
        self.assertIn(("pixbuf_get_from_window", root, 1100, 0, 180, 280), calls)
        self.assertIn(("save_to_bufferv", "jpeg", ["quality"], ["70"]), calls)
        self.assertIn(("save_to_bufferv", "jpeg", ["quality"], ["85"]), calls)

    def test_falls_back_to_scrot_when_gdk_unavailable_and_caches_negative_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_scrot = os.path.join(tmp, "scrot")
            with open(fake_scrot, "w", encoding="ascii") as f:
                f.write(
                    "#!/bin/sh\n"
                    'out=""\n'
                    'for a in "$@"; do out="$a"; done\n'
                    'python3 -c \'import sys; open(sys.argv[1], "wb").write(b"\\xff\\xd8\\xffSCROT\\xff\\xd9")\' "$out"\n'
                )
            os.chmod(fake_scrot, stat.S_IRWXU)

            d = h.Desktop()
            self.addCleanup(d.close)
            d.x = FakeX((640, 480))
            d.tools = {"xdotool": None, "scrot": fake_scrot}

            broken_gi = types.ModuleType("gi")
            probe_count = [0]

            def require_version(ns, ver):
                probe_count[0] += 1
                raise ValueError("Gdk 3.0 not available")

            broken_gi.require_version = require_version
            with unittest.mock.patch.dict(sys.modules, {"gi": broken_gi}):
                r1 = d.capture({"quality": 75})
                r2 = d.capture({"quality": 75})

            self.assertEqual(probe_count[0], 1)
            self.assertIs(d._gdk, False)
            self.assertEqual(base64.b64decode(r1["jpeg"]), b"\xff\xd8\xffSCROT\xff\xd9")
            self.assertEqual(base64.b64decode(r2["jpeg"]), b"\xff\xd8\xffSCROT\xff\xd9")

    def test_falls_back_to_scrot_when_pixbuf_returns_none(self):
        calls = []
        modules = _install_fake_gi(calls, pixbuf_fn=lambda *a: None)
        d = h.Desktop()
        d.x = FakeX((800, 600))
        d.tools = {"xdotool": None, "scrot": None}

        with unittest.mock.patch.dict(sys.modules, modules):
            with self.assertRaises(h.HelperError) as err:
                d.capture({})
        self.assertEqual(err.exception.code, "unavailable")

    def test_quality_validation_runs_before_capture(self):
        d = h.Desktop()
        d.x = FakeX((800, 600))
        with self.assertRaises(h.HelperError) as err:
            d.capture({"quality": 10})
        self.assertEqual(err.exception.code, "bad_request")


@unittest.skipUnless(_has_real_gdk_and_xvfb(), "needs Xvfb + Gdk 3.0")
class LiveXvfbGdkCaptureTests(unittest.TestCase):
    def test_real_gdk_in_memory_capture_on_xvfb(self):
        display_num = 183
        xvfb = subprocess.Popen(
            ["Xvfb", f":{display_num}", "-screen", "0", "1280x800x24", "-nolisten", "tcp"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(lambda: (xvfb.terminate(), xvfb.wait(timeout=5)))
        for _ in range(50):
            if os.path.exists(f"/tmp/.X11-unix/X{display_num}"):
                break
            time.sleep(0.05)

        script = (
            "import base64, importlib.util, json, os, sys\n"
            "sys.dont_write_bytecode = True\n"
            f"spec = importlib.util.spec_from_file_location('dh', {HELPER_PATH!r})\n"
            "h = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(h)\n"
            "d = h.Desktop()\n"
            "class FX:\n"
            "    screen = [1280, 800]\n"
            "d.x = FX()\n"
            "d.tools = {'xdotool': None, 'scrot': None}\n"
            "full = d.capture({'quality': 70})\n"
            "reg = d.capture({'quality': 80, 'region': {'x': 100, 'y': 100, 'width': 320, 'height': 200}})\n"
            "print(json.dumps({\n"
            "  'full_w': full['width'], 'full_h': full['height'],\n"
            "  'full_hdr': base64.b64decode(full['jpeg'])[:3].hex(),\n"
            "  'full_end': base64.b64decode(full['jpeg'])[-2:].hex(),\n"
            "  'reg_w': reg['width'], 'reg_h': reg['height'],\n"
            "  'reg_hdr': base64.b64decode(reg['jpeg'])[:3].hex(),\n"
            "  'shots_dir': d.shots,\n"
            "}))\n"
        )
        env = dict(os.environ, DISPLAY=f":{display_num}", LC_ALL="C.UTF-8")
        proc = subprocess.run([sys.executable, "-I", "-c", script], capture_output=True, text=True, env=env, timeout=15)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertEqual((data["full_w"], data["full_h"]), (1280, 800))
        self.assertEqual(data["full_hdr"], "ffd8ff")
        self.assertEqual(data["full_end"], "ffd9")
        self.assertEqual((data["reg_w"], data["reg_h"]), (320, 200))
        self.assertEqual(data["reg_hdr"], "ffd8ff")
        self.assertIsNone(data["shots_dir"])


if __name__ == "__main__":
    unittest.main()
