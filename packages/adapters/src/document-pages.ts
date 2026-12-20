import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A document as the pages of a design review (docs/adr/doug-0010-design-review.md, addendum 2026-12-20): a PDF, or a
 * Word, PowerPoint or Excel file (and their OpenDocument and RTF/CSV cousins), turned into one PNG per page by
 * programs already on the machine. Nothing here is a dependency of the server: each tool is looked for when a document
 * arrives, so installing one needs no restart, and a machine with none says what to install.
 *
 * PDF, in this order: `pdftoppm` (poppler), Ghostscript, then macOS's own PDFKit (always there on a Mac).
 *
 * The file is untrusted: it is converted alone (one at a time), in a folder of its own that is removed afterwards,
 * by a program that gets none of this server's environment, with a time limit, macros off and a page ceiling.
 */

/** What a document is turned into: its family decides the tool. */
export type DocumentKind = "pdf";

/** The family of a file by its name, or null when it is not a PDF. */
export function documentKind(name: string): DocumentKind | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name.trim())?.[1]?.toLowerCase();
  if (!ext) return null;
  return ext === "pdf" ? "pdf" : null;
}

export type DocumentErrorCode =
  | "off"
  | "no_tool"
  | "too_many_pages"
  | "too_large"
  | "corrupt"
  | "timeout"
  | "failed"
  | "empty";

/** A document that could not become pages. `message` is plain English that says what to do. */
export class DocumentPagesError extends Error {
  constructor(
    readonly code: DocumentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocumentPagesError";
  }
}

export type PdfEngineId = "pdftoppm" | "ghostscript" | "macos";

export interface DocumentPagesOptions {
  /** Where settings come from: `DOCUMENT_PAGES`, `DOCUMENT_PDF_ENGINE`, `PDFTOPPM_PATH`, ... */
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  exists?: (file: string) => boolean;
  which?: (name: string) => string | null;
  /** Longest side of a page's picture, in pixels. Default 1920. */
  longSide?: number;
  /** Longest one conversion may run, in seconds. Default 120. */
  timeoutSeconds?: number;
  /** Largest document accepted, in bytes. Default 100 MB. */
  maxBytes?: number;
  /** Address-space limit for each tool, in MB (Linux and other Unix, through `ulimit -v`). 0: none. */
  memoryMb?: number;
}

export interface DocumentToolStatus {
  id: string;
  /** What it is for. */
  kind: DocumentKind;
  /** Where it was found, or null. */
  path: string | null;
}

export interface DocumentPagesStatus {
  /** `DOCUMENT_PAGES=off`: nothing converts. */
  enabled: boolean;
  /** The tool a PDF would use now, or null. */
  pdf: DocumentToolStatus | null;
  /** Every tool looked for, found or not, in order of preference. */
  tools: DocumentToolStatus[];
  /** What to install for what is missing, per system. */
  hints: string[];
}

export interface ConvertOptions {
  /** Most pages accepted; more refuses the document. */
  maxPages: number;
}

export interface DocumentPages {
  kindOf(name: string): DocumentKind | null;
  status(): DocumentPagesStatus;
  /** The pages as PNG files, in order. Throws `DocumentPagesError`. */
  convert(bytes: Uint8Array, name: string, options: ConvertOptions): Promise<Uint8Array[]>;
}

const DEFAULT_LONG_SIDE = 1920;
const DEFAULT_TIMEOUT_S = 120;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

const INSTALL_PDF =
  "Install one PDF tool: Debian/Ubuntu `apt install poppler-utils`, Alpine `apk add poppler-utils`, Fedora `dnf install poppler-utils`, macOS `brew install poppler` (a Mac also has its own PDF renderer, no install needed).";
/** `name` in `candidates` (absolute paths) or on the PATH. */
interface Finder {
  platform: NodeJS.Platform;
  exists: (file: string) => boolean;
  which: (name: string) => string | null;
  env: Readonly<Record<string, string | undefined>>;
}

function finderOf(options: DocumentPagesOptions): Finder {
  return {
    platform: options.platform ?? process.platform,
    exists: options.exists ?? existsSync,
    // Read on each call, so a test's spy on Bun.which is seen.
    which: options.which ?? ((name: string) => Bun.which(name)),
    env: options.env ?? process.env,
  };
}

function findTool(f: Finder, override: string | undefined, names: string[], places: string[]): string | null {
  if (override && f.exists(override)) return override;
  for (const name of names) {
    const found = f.which(name) ?? (f.platform === "win32" ? f.which(`${name}.exe`) : null);
    if (found) return found;
  }
  return places.find((p) => f.exists(p)) ?? null;
}

export function findPdftoppm(f: Finder): string | null {
  return findTool(
    f,
    f.env.PDFTOPPM_PATH,
    ["pdftoppm"],
    ["/usr/bin/pdftoppm", "/usr/local/bin/pdftoppm", "/opt/homebrew/bin/pdftoppm"],
  );
}

export function findGhostscript(f: Finder): string | null {
  return findTool(
    f,
    f.env.GHOSTSCRIPT_PATH,
    ["gs", "gswin64c", "gswin32c"],
    ["/usr/bin/gs", "/usr/local/bin/gs", "/opt/homebrew/bin/gs"],
  );
}

/** macOS's `osascript` runs JavaScript for Automation, which reaches PDFKit; always on a Mac. */
export function findMacPdf(f: Finder): string | null {
  if (f.platform !== "darwin") return null;
  return f.exists("/usr/bin/osascript") ? "/usr/bin/osascript" : f.which("osascript");
}

/** One PDF renderer: how to find it and how to run it. */
interface PdfEngine {
  id: PdfEngineId;
  find(f: Finder): string | null;
}

const PDF_ENGINES: PdfEngine[] = [
  { id: "pdftoppm", find: findPdftoppm },
  { id: "ghostscript", find: findGhostscript },
  { id: "macos", find: findMacPdf },
];

/** The pictures a tool left in `dir`, by page number (the number at the end of each name). */
async function picturesIn(dir: string): Promise<string[]> {
  const names = (await readdir(dir).catch(() => [])).filter((n) => /\.png$/i.test(n));
  const num = (n: string) => Number(/(\d+)\.png$/i.exec(n)?.[1] ?? 0);
  return names.sort((a, b) => num(a) - num(b)).map((n) => join(dir, n));
}

/** A PNG's width and height from its header. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.byteLength < 24) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47];
  if (!sig.every((b, i) => bytes[i] === b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The macOS renderer, a JavaScript for Automation script: PDFKit draws each page as a PNG. */
const MAC_PDF_SCRIPT = `
ObjC.import('PDFKit'); ObjC.import('AppKit'); ObjC.import('Foundation');
function run(argv) {
  var input = argv[0], prefix = argv[1], last = parseInt(argv[2]), longSide = parseInt(argv[3]);
  var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(input));
  var count = 0;
  try { count = Number(doc.pageCount); } catch (e) {}
  if (!(count > 0)) return 'corrupt';
  var end = Math.min(last, count);
  for (var i = 1; i <= end; i++) {
    var page = doc.pageAtIndex(i - 1);
    var box = page.boundsForBox($.kPDFDisplayBoxMediaBox);
    var w = box.size.width, h = box.size.height;
    if (!(w > 0 && h > 0)) continue;
    var scale = longSide / Math.max(w, h);
    var image = page.thumbnailOfSizeForBox($.NSMakeSize(Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))), $.kPDFDisplayBoxMediaBox);
    var rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
    var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}));
    png.writeToFileAtomically(prefix + '-' + ('0000' + i).slice(-4) + '.png', true);
  }
  return 'ok ' + count;
}
`;

/** What the child programs see of this server's environment: the bare minimum, never a key or a database address. */
function childEnv(home: string, f: Finder): Record<string, string> {
  const env: Record<string, string> = { HOME: home, TMPDIR: home, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" };
  for (const key of ["PATH", "SYSTEMROOT", "SystemRoot"]) {
    const value = f.env[key];
    if (value) env[key] = value;
  }
  return env;
}

interface RunResult {
  code: number | null;
  timedOut: boolean;
  stderr: string;
}

/** One conversion at a time: a document is an untrusted file, and a converter can take a gigabyte. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => undefined);
  return run;
}

/** Document pages made by the tools on this machine. `null` when `DOCUMENT_PAGES=off`. */
export function createDocumentPages(options: DocumentPagesOptions = {}): DocumentPages | null {
  const env = options.env ?? process.env;
  const switchedOff = (env.DOCUMENT_PAGES ?? "").toLowerCase();
  if (["off", "false", "0", "no"].includes(switchedOff)) return null;
  const longSide = options.longSide ?? DEFAULT_LONG_SIDE;
  const timeoutMs = (options.timeoutSeconds ?? (Number(env.DOCUMENT_TIMEOUT_SECONDS) || DEFAULT_TIMEOUT_S)) * 1000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const memoryMb = options.memoryMb ?? (Number(env.DOCUMENT_MEMORY_MB) || 0);

  const finder = () => finderOf(options);

  /** The PDF tools to try, the one `DOCUMENT_PDF_ENGINE` names first (alone when it names one). */
  const pdfEngines = (f: Finder) => {
    const wanted = (f.env.DOCUMENT_PDF_ENGINE ?? "auto").toLowerCase();
    const engines = wanted === "auto" ? PDF_ENGINES : PDF_ENGINES.filter((e) => e.id === wanted);
    return engines.flatMap((e) => {
      const path = e.find(f);
      return path ? [{ id: e.id, path }] : [];
    });
  };

  const status = (): DocumentPagesStatus => {
    const f = finder();
    const tools: DocumentToolStatus[] = PDF_ENGINES.map((e) => ({ id: e.id, kind: "pdf", path: e.find(f) }));
    const [first] = pdfEngines(f);
    const pdf = first ? { id: first.id, kind: "pdf" as const, path: first.path } : null;
    const hints: string[] = [];
    if (!pdf) hints.push(INSTALL_PDF);
    return {
      enabled: true,
      pdf,
      tools,
      hints,
    };
  };

  async function run(command: string[], cwd: string, home: string, f: Finder): Promise<RunResult> {
    const wrapped =
      memoryMb > 0 && f.platform !== "win32"
        ? ["/bin/sh", "-c", 'ulimit -v "$0" 2>/dev/null; exec "$@"', String(memoryMb * 1024), ...command]
        : command;
    const proc = Bun.spawn(wrapped, {
      cwd,
      env: childEnv(home, f),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
      // A tool may start a second process: find it by the folder only this conversion uses.
      if (f.platform !== "win32") {
        Bun.spawn(["pkill", "-9", "-f", home], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      }
    }, timeoutMs);
    try {
      const reading = new Response(proc.stderr).text().catch(() => "");
      const code = await proc.exited;
      // A child the program left behind may hold the pipe open: its last words are worth half a second, no more.
      const stderr = await Promise.race([reading, new Promise<string>((done) => setTimeout(() => done(""), 500))]);
      return { code, timedOut, stderr: stderr.slice(-600).trim() };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The PDF's pages (the file is `input`), at most `limit` of them, in `out`. */
  async function renderPdf(input: string, dir: string, limit: number, f: Finder): Promise<string[]> {
    const engines = pdfEngines(f);
    if (engines.length === 0) {
      const wanted = (f.env.DOCUMENT_PDF_ENGINE ?? "auto").toLowerCase();
      throw new DocumentPagesError(
        "no_tool",
        wanted === "auto"
          ? `This server has no PDF renderer, so it cannot turn the PDF into pages. ${INSTALL_PDF} Or convert the PDF to one PNG per page yourself and send those.`
          : `DOCUMENT_PDF_ENGINE=${wanted} is not available on this server. ${INSTALL_PDF}`,
      );
    }
    let last: DocumentPagesError | null = null;
    for (const engine of engines) {
      const out = join(dir, `pages-${engine.id}`);
      await mkdir(out, { recursive: true });
      const prefix = join(out, "page");
      const home = join(dir, "home");
      const command = (() => {
        if (engine.id === "pdftoppm") {
          return [
            engine.path,
            "-png",
            "-aa",
            "yes",
            "-scale-to",
            String(longSide),
            "-f",
            "1",
            "-l",
            String(limit),
            input,
            prefix,
          ];
        }
        if (engine.id === "ghostscript") {
          return [
            engine.path,
            "-q",
            "-dSAFER",
            "-dBATCH",
            "-dNOPAUSE",
            "-dNOPROMPT",
            "-sDEVICE=png16m",
            "-dTextAlphaBits=4",
            "-dGraphicsAlphaBits=4",
            "-r150",
            "-dFirstPage=1",
            `-dLastPage=${limit}`,
            `-sOutputFile=${prefix}-%04d.png`,
            input,
          ];
        }
        return [
          engine.path,
          "-l",
          "JavaScript",
          join(dir, "render.js"),
          input,
          prefix,
          String(limit),
          String(longSide),
        ];
      })();
      if (engine.id === "macos") await writeFile(join(dir, "render.js"), MAC_PDF_SCRIPT);
      const ran = await run(command, dir, home, f);
      if (ran.timedOut) {
        throw new DocumentPagesError(
          "timeout",
          `Turning the document into pages took longer than ${timeoutMs / 1000} s and was stopped. Split it or send fewer pages.`,
        );
      }
      let pictures = await picturesIn(out);
      if (ran.code === 0 && engine.id === "ghostscript" && pictures.length > 0) {
        pictures = await fitGhostscript(pictures, engine.path, input, out, limit, longSide, dir, home, f, run);
      }
      if (pictures.length > 0) return pictures;
      last = new DocumentPagesError(
        "corrupt",
        `The PDF could not be read (${engine.id}${ran.stderr ? `: ${ran.stderr.split("\n")[0]}` : ""}). It may be damaged or protected by a password: open it, save a copy without a password and send that.`,
      );
    }
    throw last ?? new DocumentPagesError("failed", "The PDF could not be turned into pages.");
  }

  const convert = (bytes: Uint8Array, name: string, opts: ConvertOptions): Promise<Uint8Array[]> =>
    inTurn(async () => {
      if (!documentKind(name)) throw new DocumentPagesError("failed", `${name} is not a PDF.`);
      if (bytes.byteLength > maxBytes) {
        throw new DocumentPagesError(
          "too_large",
          `${name} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB: shrink its pictures or split it.`,
        );
      }
      if (bytes.byteLength === 0) throw new DocumentPagesError("empty", `${name} is empty.`);
      const f = finder();
      const dir = await mkdtemp(join(options.env?.TMPDIR ?? tmpdir(), "doc-pages-"));
      try {
        const pdf = join(dir, "document.pdf");
        await writeFile(pdf, bytes);
        const files = await renderPdf(pdf, dir, opts.maxPages + 1, f);
        if (files.length > opts.maxPages) {
          throw new DocumentPagesError(
            "too_many_pages",
            `${name} has more than ${opts.maxPages} pages, the most a piece can have. Send fewer pages.`,
          );
        }
        const pages: Uint8Array[] = [];
        for (const file of files) pages.push(new Uint8Array(await readFile(file)));
        return pages;
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    });

  return { kindOf: documentKind, status, convert };
}

/**
 * Ghostscript draws at a dpi, not a size: a page far larger than a sheet of paper (a poster, a plan) would come out
 * enormous. When any page is past 1.5 times the long side, the document is drawn again at the dpi that fits.
 */
async function fitGhostscript(
  pictures: string[],
  gs: string,
  input: string,
  out: string,
  limit: number,
  longSide: number,
  dir: string,
  home: string,
  f: Finder,
  run: (command: string[], cwd: string, home: string, f: Finder) => Promise<RunResult>,
): Promise<string[]> {
  let biggest = 0;
  for (const file of pictures) {
    const size = pngSize(new Uint8Array(await readFile(file)));
    if (size) biggest = Math.max(biggest, size.width, size.height);
  }
  if (biggest <= longSide * 1.5) return pictures;
  const dpi = Math.max(20, Math.floor((150 * longSide) / biggest));
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const ran = await run(
    [
      gs,
      "-q",
      "-dSAFER",
      "-dBATCH",
      "-dNOPAUSE",
      "-dNOPROMPT",
      "-sDEVICE=png16m",
      "-dTextAlphaBits=4",
      "-dGraphicsAlphaBits=4",
      `-r${dpi}`,
      "-dFirstPage=1",
      `-dLastPage=${limit}`,
      `-sOutputFile=${join(out, "page")}-%04d.png`,
      input,
    ],
    dir,
    home,
    f,
  );
  const again = await picturesIn(out);
  return ran.code === 0 && again.length > 0 ? again : pictures;
}

/** A line per tool for a person reading `bun run doctor:documents`. */
export function documentStatusLines(status: DocumentPagesStatus): string[] {
  if (!status.enabled) return ["Documents as pages: off (DOCUMENT_PAGES=off)"];
  const lines = status.tools.map((t) => `${t.path ? "ok     " : "absent "} ${t.id.padEnd(12)} ${t.path ?? "-"}`);
  lines.push(`PDF files    : ${status.pdf ? `by ${status.pdf.id}` : "NOT available"}`);
  for (const hint of status.hints) lines.push(`  -> ${hint}`);
  return lines;
}
