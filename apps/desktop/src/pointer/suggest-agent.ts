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
const MAX_CORPUS = 1200;

interface Specialists {
  coder: PointerAgent | null;
  creative: PointerAgent | null;
}

const specialistCache = new WeakMap<readonly PointerAgent[], Specialists>();

let lastAgents: readonly PointerAgent[] | undefined;
let lastTarget: ScreenHitTarget | null | undefined;
let lastResult: AgentSuggestion | null = null;

function findMatching(agents: readonly PointerAgent[], pattern: RegExp): PointerAgent | null {
  for (const agent of agents) {
    if (pattern.test(agent.handle) || pattern.test(agent.name)) return agent;
  }
  return null;
}

function specialistsFor(agents: readonly PointerAgent[]): Specialists {
  let cached = specialistCache.get(agents);
  if (cached) return cached;
  const coderMatch = findMatching(agents, CODER_HANDLE);
  const creativeMatch = findMatching(agents, DESIGN_HANDLE);
  cached = {
    coder: coderMatch && !coderMatch.isRightHand ? coderMatch : null,
    creative: creativeMatch && !creativeMatch.isRightHand ? creativeMatch : null,
  };
  specialistCache.set(agents, cached);
  return cached;
}

function appendPart(acc: string, part: string | null | undefined): string {
  const rem = MAX_CORPUS - acc.length;
  if (rem <= 0) return acc;
  if (rem === 1) return `${acc} `;
  const text = part ?? "";
  return text.length > rem - 1 ? `${acc} ${text.slice(0, rem - 1)}` : `${acc} ${text}`;
}

function buildCorpus(target: ScreenHitTarget): string {
  let out = target.app.length > MAX_CORPUS ? target.app.slice(0, MAX_CORPUS) : target.app;
  if (out.length < MAX_CORPUS) out = appendPart(out, target.bundleId);
  if (out.length < MAX_CORPUS) out = appendPart(out, target.windowTitle);
  if (out.length < MAX_CORPUS) out = appendPart(out, target.label);
  if (out.length < MAX_CORPUS) out = appendPart(out, target.text);
  return out;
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
  if (agents === lastAgents && target === lastTarget) return lastResult;

  const { coder, creative } = specialistsFor(agents);
  let result: AgentSuggestion | null = null;
  if (coder || creative) {
    const corpus = buildCorpus(target);
    if (coder && CODE_SIGNAL.test(corpus)) {
      result = { agent: coder, reason: "código" };
    } else if (creative && DESIGN_SIGNAL.test(corpus)) {
      result = { agent: creative, reason: "criativo" };
    }
  }

  lastAgents = agents;
  lastTarget = target;
  lastResult = result;
  return result;
}
