import { useEffect, useMemo, useState } from "react";

interface DesktopBuild {
  target: "darwin" | "windows" | "linux";
  arch: "aarch64" | "x86_64";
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

function desktopTargetOf(userAgent: string, cpu?: string | null): DesktopBuild | null {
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

/**
 * The desktop build for the computer this page is open on: from the user agent at once, then from the browser's own
 * report of the chip where it gives one (a Windows on ARM says x64 in its user agent). Null on a phone or a tablet.
 */
export function useDesktopHere(): DesktopBuild | null {
  const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  const [cpu, setCpu] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void desktopCpu().then((value) => {
      if (live) setCpu(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return useMemo(() => (agent ? desktopTargetOf(agent, cpu) : null), [agent, cpu]);
}
