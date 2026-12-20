# PDFs as design slides: what to install

A PDF sent as a slide of a design piece becomes one picture per page (up to 60 in all). The server only ever stores
pictures. DougBot looks for the converters each time a PDF arrives, so installing one needs no restart.
Check what this machine has: `bun run doctor:documents` (add `-- --try file.pdf` to convert one).

| Tool | Where it is looked for |
|---|---|
| `pdftoppm` (poppler) | `PDFTOPPM_PATH`, the PATH, `/usr/bin`, `/usr/local/bin`, `/opt/homebrew/bin` |
| Ghostscript `gs` | `GHOSTSCRIPT_PATH`, the PATH, the same folders |
| macOS's own PDFKit (through `osascript`) | always there on a Mac; no install |

The first found is used, in that order; `DOCUMENT_PDF_ENGINE=pdftoppm|ghostscript|macos` picks one.

## Docker (VPS or any host)

The standard image has poppler: nothing to do.

## Linux without Docker

    sudo apt install poppler-utils      # Debian / Ubuntu
    apk add poppler-utils               # Alpine
    sudo dnf install poppler-utils      # Fedora

## macOS

Nothing is needed: macOS's renderer is used. `brew install poppler` makes `pdftoppm` the first choice.

## Limits and safety

- One conversion at a time, in a folder of its own that is removed afterwards, by a program that gets none of the
  server's environment (no keys, no database address).
- Time limit `DOCUMENT_TIMEOUT_SECONDS` (120), optional memory limit `DOCUMENT_MEMORY_MB` (0: none), at most 60 pages,
  files up to 100 MB. A page is drawn at 1920 px on its long side.
- `DOCUMENT_PAGES=off` refuses PDFs as slides.

## What is lost

Links and selectable text: the page becomes a picture.
