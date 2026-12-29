import { downloadSearch, systemOfParam } from "../../components/install/system";
import { element } from "./element";
import { bindWaitlist } from "./waitlist";

function phoneOf(userAgent: string, touchPoints = 0): "ios" | "android" | null {
  if (/Android/i.test(userAgent)) return "android";
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "ios";
  return /Macintosh/i.test(userAgent) && touchPoints > 1 ? "ios" : null;
}

async function desktopCpu(): Promise<string | null> {
  const data = (
    globalThis.navigator as
      | { userAgentData?: { getHighEntropyValues?(hints: string[]): Promise<{ architecture?: string }> } }
      | undefined
  )?.userAgentData;
  if (!data?.getHighEntropyValues) return null;
  try {
    return (await data.getHighEntropyValues(["architecture"])).architecture ?? null;
  } catch {
    return null;
  }
}

function desktopTargetOf(
  userAgent: string,
  cpu?: string | null,
): { target: "darwin" | "windows" | "linux"; arch: "aarch64" | "x86_64" } | null {
  if (/Android|iPhone|iPad|iPod/i.test(userAgent)) return null;
  if (/Windows/i.test(userAgent)) {
    const arm = cpu === "arm" || /\b(aarch64|arm64)\b/i.test(userAgent);
    return { target: "windows", arch: arm ? "aarch64" : "x86_64" };
  }
  if (/Macintosh|Mac OS X/i.test(userAgent)) {
    return { target: "darwin", arch: cpu === "x86" ? "x86_64" : "aarch64" };
  }
  const arm = cpu === "arm" || /\b(aarch64|arm64)\b/i.test(userAgent);
  if (!arm && !/x86_64|x64|amd64/i.test(userAgent)) return null;
  return { target: "linux", arch: arm ? "aarch64" : "x86_64" };
}

export function mount(page: HTMLElement, form: HTMLFormElement) {
  const listener = bindWaitlist(form, page.lang, () => {
    listener.dispose();
    form.remove();
    for (const text of page.querySelectorAll<HTMLElement>("[data-done]")) text.textContent = text.dataset.done || "";
    element(page, "#lista h2").focus();
  });
  return listener;
}

/** Use the same release as /download. Leave its guide in place on phones, ambiguous hardware and failures. */
export async function directDownload(page: HTMLElement) {
  const button = page.querySelector<HTMLAnchorElement>("a[data-start]");
  const agent = navigator.userAgent;
  if (!button || phoneOf(agent, navigator.maxTouchPoints) || !/Windows|Macintosh|Linux/i.test(agent)) return;
  const cpu = await desktopCpu();
  const build = desktopTargetOf(agent, cpu);
  if (!build || (build.target === "darwin" && cpu !== "arm" && cpu !== "x86")) return;
  const { target, arch } = build;
  const tab = page.querySelector<HTMLElement>(`[data-target="${target}"]`);
  const label = arch === "aarch64" ? tab?.dataset.arm64 : tab?.dataset.amd64;
  if (!label) return;
  try {
    const response = await fetch(`/api/desktop/latest?target=${target}&arch=${arch}`);
    if (!response.ok || !button.isConnected) return;
    const { latestUrl } = await response.json();
    if (typeof latestUrl !== "string") return;
    const url = new URL(latestUrl, location.origin);
    if (
      url.origin !== location.origin ||
      url.pathname !== "/api/desktop/download/latest" ||
      url.searchParams.get("target") !== target ||
      url.searchParams.get("arch") !== arch
    )
      return;
    button.href = url.href;
    button.download = "";
    element(button, "span").textContent = label;
  } catch {
    // The static link works without the release service.
  }
}

export function install(panel: HTMLElement, tab: HTMLButtonElement, arm = tab.dataset.way === "mac") {
  const { target, title, amd64, arm64 } = tab.dataset;
  const system = systemOfParam(tab.dataset.way);
  const desktop = element(panel, ".lp-desktop");
  desktop.hidden = !target;
  element(panel, ".lp-server").hidden = !!target;
  if (!target || !system) return;
  element(desktop, "h3").textContent = title || "";
  const arch = element(desktop, "button");
  arch.textContent = (arm ? arch.dataset.x64 : arch.dataset.arm) || "";
  arch.onclick = () => install(panel, tab, !arm);
  const version = element(desktop, "[data-version]");
  version.textContent = "";
  const search = downloadSearch(system, arm);
  const link = (container: HTMLElement, text: string) => {
    const anchor = document.createElement("a");
    anchor.href = `/download?system=${system}${search.arch ? `&arch=${search.arch}` : ""}`;
    anchor.textContent = text;
    container.textContent = "";
    container.append(anchor);
    return anchor;
  };
  const guide = element(desktop, "[data-guide]");
  link(guide, guide.dataset.guide || "");
  const button = link(element(desktop, "[data-download-link]"), (arm ? arm64 : amd64) || "");
  button.className = "ac-btn ac-btn--primary";
  fetch(`/api/desktop/latest?target=${target}&arch=${arm ? "aarch64" : "x86_64"}`)
    .then((response) => response.ok && response.json())
    .then((release) => {
      if (!release || !button.isConnected) return;
      const url = release.latestUrl || release.url;
      if (typeof url !== "string" || !/^(?:https?:\/\/|\/[^/])/.test(url)) return;
      button.href = url;
      button.download = "";
      version.textContent = release.version;
    })
    .catch(() => {});
}
