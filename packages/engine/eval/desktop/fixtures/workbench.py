import os
import re
import sys
from pathlib import Path

import gi

home = Path.cwd()
if not (
    home.name.startswith("desktop-benchmark-")
    and os.environ.get("XDG_RUNTIME_DIR") == str(home)
    and os.environ.get("XAUTHORITY", "").startswith(str(home / "xvfb-run."))
    and os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").startswith("unix:path=/tmp/dbus-")
    and re.fullmatch(r":(99|[1-9]\d{2,})", os.environ.get("DISPLAY", ""))
):
    raise SystemExit("Private desktop required")

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk

title, task = sys.argv[1:]
GLib.set_prgname(title)
GLib.set_application_name(title)
window = Gtk.Window(title=title)
window.set_border_width(24)
window.set_default_size(520, 300)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
window.add(box)
receipt = Gtk.Label(label="Pronto")
tickets = [("T-172", "Urgentes"), ("T-127", "Arquivados"), ("T-217", "Urgentes")]


def show(text):
    receipt.set_text(text)
    draft = home / "receipt.tmp"
    draft.write_text(receipt.get_text(), encoding="utf-8")
    draft.replace(home / "receipt")


def button(parent, name, on_click):
    control = Gtk.Button(label=name)
    control.connect("clicked", on_click)
    parent.add(control)


def choices(parent, label, options):
    row = Gtk.Box(spacing=12)
    row.add(Gtk.Label(label=label))
    controls = []
    for option in options:
        control = Gtk.RadioButton.new_with_label_from_widget(controls[0] if controls else None, option)
        row.add(control)
        controls.append(control)
    parent.add(row)
    return controls


def selected(controls):
    return next(control.get_label() for control in controls if control.get_active())


def filter_queue():
    box.add(Gtk.Label(label="Fila de atendimento"))
    filters = Gtk.Box(spacing=12)
    box.add(filters)
    listing = Gtk.Label()
    box.add(listing)

    def apply(group):
        visible = [ticket for ticket, category in tickets if group == "Todos" or category == group]
        listing.set_text("\n".join(visible))
        show(f"{group}: {', '.join(listing.get_text().splitlines())}")

    for name in ("Todos", "Urgentes", "Arquivados"):
        button(filters, name, lambda control: apply(control.get_label()))
    apply("Todos")


def settings():
    box.add(Gtk.Label(label="Preferências de alertas"))
    box.add(Gtk.Label(label="Nome de exibição"))
    display = Gtk.Entry()
    display.get_accessible().set_name("Nome de exibição")
    box.add(display)
    frequency = choices(box, "Frequência", ["Diária", "Semanal", "Mensal"])
    channels = [Gtk.CheckButton(label=channel) for channel in ("E-mail", "Celular")]
    for channel in channels:
        box.add(channel)

    def reset(_button):
        display.set_text("Ana")
        frequency[0].set_active(True)
        channels[0].set_active(True)
        channels[1].set_active(False)

    def save(_button):
        active = [channel.get_label() for channel in channels if channel.get_active()]
        show(f"Salvo: {display.get_text()} | {selected(frequency)} | {', '.join(active)}")

    reset(None)
    button(box, "Salvar", save)
    button(box, "Restaurar", reset)


def distribution():
    box.add(Gtk.Label(label="Distribuição de chamados"))
    items = Gtk.Box(spacing=12)
    box.add(items)
    form = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
    ticket = Gtk.Label()
    form.add(ticket)
    owner = choices(form, "Responsável", ["Caio", "Lia", "Ivo"])

    def open_ticket(control):
        ticket.set_text(control.get_label().split()[1])
        owner[0].set_active(True)
        if not form.get_parent():
            box.add(form)
            form.show_all()

    def assign(_button):
        show(f"Atribuído: {ticket.get_text()} → {selected(owner)}")
        box.remove(form)

    for number, _category in tickets:
        button(items, f"Abrir {number}", open_ticket)
    button(form, "Confirmar atribuição", assign)


{"filter": filter_queue, "settings": settings, "ticket": distribution}[task]()
box.pack_end(receipt, False, False, 0)
window.connect("destroy", Gtk.main_quit)
window.show_all()
show(receipt.get_text())
Gtk.main()
