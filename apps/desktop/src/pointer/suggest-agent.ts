import type { PointerAgent, ScreenHitTarget } from "../host/types";

export interface AgentSuggestion {
  agent: PointerAgent;
  reason: string;
}

const CODE_SIGNAL =
  /\b(vs\s*code|visual studio code|cursor|xcode|terminal|iterm|warp|ghostty|kitty|alacritty|github|gitlab|bitbucket|linear|postman|insomnia|docker|tableplus|datagrip|intellij|webstorm|pycharm|neovim|typescript|javascript|python|rust|golang|traceback|syntaxerror|typeerror|referenceerror|pull request|stack trace|localhost:\d+)\b/i;

const DESIGN_SIGNAL =
  /\b(figma|canva|photoshop|illustrator|sketch|framer|after effects|premiere|capcut|davinci|meta ads|facebook ads|google ads|ads manager|instagram|tiktok|youtube studio|behance|dribbble|criativo|campanha|an[uú]ncio|roas|ctr|cpm)\b/i;

const CODER_HANDLE = /(junin|dev|code|eng|tech|build|infra)/i;
const DESIGN_HANDLE = /(chess|rosa|sony|design|mkt|marketing|copy|social|criativo|ads|media)/i;

function findMatching(agents: readonly PointerAgent[], pattern: RegExp): PointerAgent | null {
  return agents.find((a) => pattern.test(a.handle) || pattern.test(a.name)) ?? null;
}

/**
 * Picks the best specialist agent in the workspace for the screen element the user pointed at.
 * Returns null when no specialist stands out (keeping the workspace's default Right Hand / Doug).
 */
export function suggestAgentForScreen(
  agents: readonly PointerAgent[],
  target: ScreenHitTarget | null,
): AgentSuggestion | null {
  if (!target || agents.length < 2) return null;
  const corpus = [target.app, target.bundleId ?? "", target.windowTitle ?? "", target.label ?? "", target.text ?? ""]
    .join(" ")
    .slice(0, 1200);

  if (CODE_SIGNAL.test(corpus)) {
    const coder = findMatching(agents, CODER_HANDLE);
    if (coder && !coder.isRightHand) {
      return { agent: coder, reason: "código" };
    }
  }

  if (DESIGN_SIGNAL.test(corpus)) {
    const creative = findMatching(agents, DESIGN_HANDLE);
    if (creative && !creative.isRightHand) {
      return { agent: creative, reason: "criativo" };
    }
  }

  return null;
}
