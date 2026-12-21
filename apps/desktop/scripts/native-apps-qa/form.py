import signal
import sys
import time
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

name, output = sys.argv[1:]
GLib.set_prgname(name)
GLib.set_application_name(name)
window = Gtk.Window(title=name)
window.set_border_width(20)
window.set_default_size(360, 150)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12)
window.add(box)
draft = Gtk.Entry()
draft.get_accessible().set_name("Draft")
apply_button = Gtk.Button(label="Apply")
cancel_button = Gtk.Button(label="Cancel")
receipt = Gtk.Label(label="Ready")
clicks = 0
for control in (draft, apply_button, cancel_button, receipt):
    box.add(control)


def report():
    Path(output).write_text(receipt.get_text(), encoding="utf-8")


def apply_draft(_button):
    global clicks
    Path(output + ".clicked_at").write_text(str(time.time_ns()), encoding="utf-8")
    clicks += 1
    receipt.set_text(f"Applied {clicks}: {draft.get_text()}")
    GLib.idle_add(report)


def entered(_widget, _event, name):
    Path(output + ".entered_at").write_text(str(time.time_ns()), encoding="utf-8")
    Path(output + ".position").write_text(f"{_event.x_root} {_event.y_root}", encoding="utf-8")
    Path(output + ".hover").write_text(name, encoding="utf-8")
    return False


def replace_action():
    apply_button.set_label("Publish")
    GLib.idle_add(lambda: receipt.set_text("Replaced") or report())
    return False


def restore_controls():
    draft.set_sensitive(True)
    apply_button.set_sensitive(True)
    Path(output + ".restored").write_text(draft.get_text(), encoding="utf-8")
    return False


def disable_controls():
    draft.set_sensitive(False)
    apply_button.set_sensitive(False)
    GLib.timeout_add(1200, restore_controls)
    Path(output + ".disabled").write_text("yes", encoding="utf-8")
    return True


def change_document():
    global apply_button, draft
    if not Path(output + ".recreated").exists():
        draft.destroy()
        draft = Gtk.Entry()
        draft.get_accessible().set_name("Draft")
        draft.connect("changed", lambda field: Path(output + ".value").write_text(field.get_text(), encoding="utf-8"))
        draft.connect("enter-notify-event", entered, "Draft")
        box.add(draft)
        box.reorder_child(draft, 0)
        apply_button.destroy()
        apply_button = Gtk.Button(label="Apply")
        apply_button.connect("clicked", apply_draft)
        apply_button.connect("enter-notify-event", entered, "Apply")
        box.add(apply_button)
        box.reorder_child(apply_button, 1)
        window.show_all()
        GLib.idle_add(lambda: Path(output + ".recreated").touch())
        return True
    window.set_title(name + " Other")
    GLib.idle_add(lambda: Path(output + ".changed").touch())
    return False


GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGHUP, change_document)
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR2, disable_controls)
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGUSR1, replace_action)
draft.connect("changed", lambda field: Path(output + ".value").write_text(field.get_text(), encoding="utf-8"))
apply_button.connect("clicked", apply_draft)
cancel_button.connect("clicked", lambda *_args: Path(output).write_text("Cancelled", encoding="utf-8"))
for widget, label in ((draft, "Draft"), (apply_button, "Apply"), (cancel_button, "Cancel")):
    widget.connect("enter-notify-event", entered, label)
window.connect("destroy", Gtk.main_quit)
window.show_all()
GLib.idle_add(report)
Gtk.main()
