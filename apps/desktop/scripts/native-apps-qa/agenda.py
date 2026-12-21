import os
from pathlib import Path

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

parent = os.getppid()
window = Gtk.Window(title="Agenda")
window.set_decorated(False)
window.set_default_size(448, 250)
window.move(0, 0)
items = Gtk.Fixed()
window.add(items)


def entry(top, text):
    label = Gtk.Label()
    label.set_markup(text)
    items.put(label, 36, top)
    return label


entry(40, '<b>AGENDA    /    Equipe de produto</b>')
meeting = entry(96, '<span background="#ebdbb0" size="large"> 09:00    Revisão do protótipo </span>')
entry(150, '<span background="#baded4" size="large"> 14:30    Planejamento da semana </span>')
window.show_all()


def update():
    if os.getppid() != parent or Path("stop").exists():
        Gtk.main_quit()
        return False
    if Path("change").exists() and not Path("changed").exists():
        meeting.set_markup('<span background="#b7d7ff" size="large"> 11:00    Revisão do protótipo </span>')
        GLib.timeout_add(200, changed)
        Path("change").unlink()
    return True


def changed():
    Path("changed").touch()
    return False


GLib.timeout_add(50, update)
GLib.timeout_add_seconds(45, Gtk.main_quit)
Path("ready").touch()
Gtk.main()
