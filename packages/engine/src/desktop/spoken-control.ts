import { navigationButton } from "@dougbot/adapters/voice-navigation";
import { ownTyped } from "../message-origin";
import type { Message } from "../messages";
import type { Approval } from "../tools/gateway";
import type { ToolDefinition } from "../tools/types";

const portuguese =
  /^(?:(?:doug|por favor),? )?(clique|clica|aponte|aponta) (?:uma vez )?(?:com o mouse )?(?:em |no botão |no |para o botão )(.+?) (?:no|na) (?:aplicativo |app )?(.+?)\.?$/iu;
const english = /^(?:(?:doug|please),? )?(click|point at|point to) (?:on )?(?:the )?(.+?) (?:button )?in (.+?)\.?$/iu;
const simpleName = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._+-]*(?: [\p{L}\p{N}][\p{L}\p{M}\p{N}._+-]*){0,3}$/u;
const qualifier =
  /(?:^| )(?:e|ou|mas|sem|nem|se|não|depois|antes|então|também|aí|quando|no|na|em|por|favor|para|com|and|or|but|without|unless|not|then|also|next|if|when|please|in|to|with|before|after)(?: |$)/iu;

function nameOf(raw: string, limit: number) {
  const quoted = /^(?:"([^"]+)"|“([^”]+)”)$/u.exec(raw);
  const value = quoted?.[1] ?? quoted?.[2] ?? raw;
  if (!simpleName.test(value) || value.length > limit || /\.(?:$|[. ])/u.test(value)) return null;
  if (
    !quoted &&
    (qualifier.test(value) ||
      /^(?:(?:this|that|the) button|button|it|here|there|this|that|botão|isso|isto|aqui|ali|nele|nela|este botão|esse botão)$/iu.test(
        value,
      ))
  )
    return null;
  return value;
}

const motionPt =
  /^(?:lev[ae]|mov[ae]|coloca|coloque|ponha|põe|posicion[ae]) (?:o )?(?:mouse|cursor|ponteiro) (?:(?:aí (?:em )?|em )cima (?:do|da|de) |até |em |para |pra |pro |no |sobre )(?:o )?(?:botão )?(.+)$/iu;
const informalButton =
  /^(?:me (?:mostr[ae]|apont[ae]) |mostr[ae] (?:pra|para) mim onde (?:fica|está) )(?:o )?botão (.+)$/iu;
const courteousEnd = /, por favor[.!]?$/iu;
const motionEn =
  /^(?:(?:move|put|place|position) (?:the )?(?:mouse|cursor|pointer) (?:to|on|over)|hover over) (?:the )?(.+?)(?: button)?$/iu;
const lead = /^(?:(?:doug|please|por favor),? )+/iu;
const englishCommand = (text: string) => {
  const request = text.replace(lead, "");
  return /^(?:click|point|show me|scroll|open)\b/iu.test(request) || motionEn.test(request);
};
const negativeAction =
  /^(?:(?:doug|please|por favor)[, ]+)*(?:(?:n[aã]o|no|nem|nunca|never|do not|don['’]?t)[, ]+)+(?:please |por favor |o )?(?:(?:me )?mostr[ae] (?:(?:o )?botão|onde|pra mim|para mim)|me apont[ae]|clique|clica|clicar|cliques|cliquem|aponte|aponta|apontar|mova|mexe|mexa|click|point|move|press|tap|hover over|(?:lev[ae]|coloca|coloque|ponha|põe|posicion[ae]|put|place|position) (?:o |the )?(?:mouse|ponteiro|cursor|pointer))(?=[\s,.!?]|$)/iu;

export function declinedDesktopAction(text: string) {
  return negativeAction.test(text.trim().normalize("NFC").replace(/\s+/gu, " "));
}

const noClick =
  /,? (?:sem clicar|without clicking|(?:mas )?n[aã]o (?:clique|clica)|(?:but )?(?:don['’]?t|do not) click)[.!]?$/iu;
const cancelledLabel =
  /^(?:(?:click|point (?:at|to)) (?:on )?(?:the )?(?:cancel|stop)(?: button)?|apont[ae] (?:no|para o) botão cancel)[.!]?$/iu;
const correction =
  /(?:^|[\s,.;:!?…–—-])(?:n[aã]o|nem|nunca|not|never|don['’]?t|no wait|no click|never mind|nevermind|cancel that|esquece|deixa pra lá|esper[ae]|pera|aguard[ae]|pare|wait|hold on|quer dizer|ou melhor|ali[aá]s|digo|actually|i mean|rather|instead)(?=[\s,.;:!?…–—-]|$)|(?:[,.;:!?…–—-] *| (?:agora |então |pode )?)(?:cancel[ae]|stop|cancel|no)[.!]?$/iu;

const controlChars = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const exactCommandLead = /^(?:(?:doug|por favor|please),? )?(?:cliqu|clica|apont|click|point)/iu;
const quickNegLead = /^(?:[\s,.;:!?…–—]|n|d|p)/i;
const startsWithNegation =
  /^[\s,.;:!?…–—]*(?:(?:doug|please|por favor)[\s,.;:!?…–—]+)*(?:n[aã]o|nem|nunca|no|never|don['’]?t)(?:[\s,.;:!?…–—]|$)/iu;
function hasNonAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}
const nfc = (s: string) => (hasNonAscii(s) ? s.normalize("NFC") : s);

const negation = /^(?:n[aã]o|nem|nunca|no|never|do not|don['’]?t)$/iu;
const filler = /^(?:o|a|me|pra|para|please|por|favor|the)$/iu;
const stem = (word: string) => word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().slice(0, 4);

function contradictoryNormalized(normalized: string) {
  if (!quickNegLead.test(normalized) || !startsWithNegation.test(normalized)) return false;
  const words = normalized
    .replace(lead, "")
    .split(/[\s,.;:!?…–—]+/u)
    .filter(Boolean);
  let at = 0;
  while (at < words.length && (negation.test(words[at] ?? "") || /^(?:doug|please)$/iu.test(words[at] ?? ""))) at++;
  if (!at || !negation.test(words[at - 1] ?? "")) return false;
  while (at < words.length && filler.test(words[at] ?? "")) at++;
  const verb = words[at];
  if (!verb || verb.length < 4) return false;
  const verbStem = stem(verb);
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i];
    if (word && word.length >= 4 && stem(word) === verbStem) return true;
  }
  return false;
}

/**
 * A refusal that the same sentence takes back ("Não aplique e aplicar.", "Don't click Apply, click Save."): a negated
 * verb whose stem comes again after it. Never an action, on any path; the person is asked again.
 */
export function contradictoryDesktopAction(text: string) {
  return contradictoryNormalized(nfc(text.trim()));
}

function ambiguousNormalized(normalized: string, collapsed: string) {
  if (contradictoryNormalized(normalized)) return true;
  const command = collapsed.replace(lead, "");
  const click = /^(?:clique|clica|click) /iu.test(command);
  const motion = !click && (motionPt.test(command) || motionEn.test(command) || informalButton.test(command));
  const pointing = !click && !motion && /^(?:apont[ae]|point (?:to|at)) /iu.test(command);
  const named =
    !click &&
    !motion &&
    !pointing &&
    /^(?:me mostr[ae] (?:o |a )?(?:campo|aba|caixa de seleção|item de menu|opção|interruptor|lista suspensa|link) |show me .+ (?:field|tab|checkbox|menu item|option|switch|dropdown|link)\b)/iu.test(
      command,
    );
  const hasShowWhere = !click && !pointing && !motion && !named ? showWhere.test(command) : false;
  if (!click && !pointing && !motion && !named && !hasShowWhere) return false;
  const intent = click ? command : (motion ? command.replace(courteousEnd, "") : command).replace(noClick, "");
  if (/^show me where to click to cancel\.?$/iu.test(intent)) return false;
  const direction = intent.replace(/[.!]$/u, "");
  const namedButton = informalButton.exec(direction)?.[1] ?? motionPt.exec(direction)?.[1];
  if (namedButton && /^cancel$/iu.test(namedButton) && / botão cancel$/iu.test(direction)) return false;
  if (cancelledLabel.test(intent) || /^(?:cancel|stop)$/iu.test(motionEn.exec(direction)?.[1] ?? "")) return false;
  if (correction.test(intent.replace(/"[^"]*"|“[^”]*”/gu, ""))) return true;
  if (click) return /\b(?:sem clicar|without clicking)\b/iu.test(command);
  if (hasShowWhere || (named && showWhere.test(command))) {
    const guide = command.replace(/[.!]$/u, "").replace(noClick, "");
    return !voiceGuideTarget(guide) && /\b(?:clic\w*|cliqu\w*|click\w*|tap|press)\b/iu.test(guide);
  }
  return (
    (pointing || motion || named) && /\b(?:clic\w*|cliqu\w*|click\w*|apert\w*|pression\w*|tap|press)\b/iu.test(intent)
  );
}

export function ambiguousDesktopAction(text: string) {
  const normalized = nfc(text.trim());
  return ambiguousNormalized(normalized, normalized.replace(/\s+/gu, " "));
}

export function validVoiceApp(value: string) {
  return (
    value.length <= 64 &&
    simpleName.test(value) &&
    !/\.(?:$|[. ])/u.test(value) &&
    !/^(?:Screen|Desktop|Window|DougBot|agentes\.chat)$/iu.test(value)
  );
}

function exactDesktopCommandInner(text: string, focusApp: string | undefined, skipAmbiguous: boolean) {
  if (text.length > 200 || controlChars.test(text)) return null;
  if (!exactCommandLead.test(text)) return null;
  if (focusApp !== undefined && !validVoiceApp(focusApp)) return null;
  const command = text.replace(noClick, "");
  const explicit = portuguese.exec(command) ?? english.exec(command);
  const focus = focusApp;
  const short = command.replace(/\.$/u, "");
  const match =
    explicit ?? (focus ? (portuguese.exec(`${short} no DougFocus`) ?? english.exec(`${short} in DougFocus`)) : null);
  if (!match) return null;
  const button = nameOf(match[2] ?? "", 100);
  const app = explicit ? nameOf(match[3] ?? "", 64) : focus;
  if (
    !button ||
    !app ||
    (focus && (app !== focus || (!explicit && /(?:^| )(?:app|aplicativo|window|janela)(?: |$)/iu.test(button))))
  )
    return null;
  const point = /^(?:apont|point)/iu.test(match[1] ?? "");
  if (command !== text && !point) return null;
  if (!skipAmbiguous && ambiguousDesktopAction(text)) return null;
  const pt = /^(?:aponte|aponta|clique|clica)$/iu.test(match[1] ?? "");
  if (point)
    return {
      do: "point" as const,
      app,
      guide: `button ${button}`,
      why: pt
        ? `Você pediu para apontar o botão “${button}” em ${app}, sem clicar.`
        : `You asked to point to the “${button}” button in ${app} without clicking.`,
    };
  return {
    do: "click" as const,
    app,
    button,
    why: pt
      ? `Você pediu um clique no botão “${button}” em ${app}. Confirme o destino antes de continuar.`
      : `You asked to click the “${button}” button in ${app} once. Check the target before continuing.`,
  };
}

export function exactDesktopCommand(text: string, focusApp?: string) {
  return exactDesktopCommandInner(text, focusApp, false);
}

const showWhere =
  /^(?:(?:doug|por favor|please),? )?(?:(?:me )?mostr[ae] onde (?:eu clico para |clicar para |eu |posso |consigo |fica |está )?|show me where (?:to click to |to click for |i can |to |the )?)(.+)$/iu;
const conflicting =
  /\b(?:e|ou|mas|nem|se|n[aã]o|nunca|depois|antes|também|quando|sem|cliqu\w*|clic\w*|apont\w*|app|aplicativo|janela|no|na|and|or|but|not|then|also|next|if|when|without|before|after|never|click\w*|press|tap|window|in)\b/iu;

export function voiceGuideTarget(guide: string) {
  const phrase = showWhere.exec(guide)?.[1];
  if (
    !phrase ||
    phrase.length > 100 ||
    !/^[\p{L}\p{N}]+(?:[ -][\p{L}\p{M}\p{N}]+){0,11}$/u.test(phrase) ||
    conflicting.test(phrase) ||
    /^(?:isso|isto|aqui|ali|eu|posso|consigo|fica|está|o|a|the|to|i can|it|this|that)$/iu.test(phrase)
  )
    return null;
  return phrase;
}

function namedDirection(command: string) {
  if (/\b(?:botão|button)\b/iu.test(command)) return null;
  const pt =
    /^(?:(?:me )?mostr[ae] onde (?:(?:fica|está) )?|me mostr[ae] |apont[ae] (?:para |pra |no |na |em |pro ))(?:o |a )?(.+)$/iu.exec(
      command,
    );
  const en =
    /^show me where (?:the )?(.+?)(?: is)?$/iu.exec(command) ??
    /^(?:show me |point (?:to|at) )(?:the )?(.+)$/iu.exec(command);
  const portuguese = pt?.[1] ?? motionPt.exec(command)?.[1];
  const english = en?.[1] ?? motionEn.exec(command)?.[1];
  const prefix = /^(?:a )?(campo|aba|caixa de seleção|item de menu|opção|interruptor|lista suspensa|link) (.+)$/iu.exec(
    portuguese ?? "",
  );
  const suffix = /^(?!where |to |i can )(.+) (field|tab|checkbox|menu item|option|switch|dropdown|link)$/iu.exec(
    english ?? "",
  );
  if (prefix?.[1] && prefix[2]) return { role: prefix[1], label: prefix[2] };
  if (suffix?.[1] && suffix[2]) return { role: suffix[2], label: suffix[1] };
  return null;
}

export function namedVoiceControl(text: string) {
  return namedDirection(text.replace(lead, "").replace(noClick, "").replace(/[.!]$/u, ""));
}

function spokenDesktopCommandInner(text: string, focusApp: string | undefined, skipAmbiguous: boolean) {
  if (text.length > 200 || controlChars.test(text)) return null;
  let ambiguous: boolean | undefined = skipAmbiguous ? false : undefined;
  const isAmbiguous = () => (ambiguous ??= ambiguousDesktopAction(text));
  const focusValid = focusApp !== undefined && validVoiceApp(focusApp);
  if (focusApp) {
    const named = namedVoiceControl(text);
    if (named) {
      if (!focusValid || isAmbiguous() || nameOf(named.label, 100) !== named.label || conflicting.test(named.label))
        return null;
      return {
        do: "point" as const,
        app: focusApp,
        guide: text,
        why: englishCommand(text)
          ? `You asked to point to a named control in ${focusApp} without clicking.`
          : `Você pediu para apontar um controle em ${focusApp}, sem clicar.`,
      };
    }
  }
  const exact = exactDesktopCommandInner(text, focusApp, true);
  if (exact) return isAmbiguous() ? null : exact;
  if (!focusApp || !focusValid) return null;
  if (isAmbiguous()) return null;
  const movement = text.replace(lead, "").replace(courteousEnd, "").replace(noClick, "").replace(/\.$/u, "");
  const pt = motionPt.exec(movement) ?? informalButton.exec(movement);
  const targetName = (pt ?? motionEn.exec(movement))?.[1];
  if (targetName) {
    const label = nameOf(targetName, 100);
    if (
      !label ||
      conflicting.test(label) ||
      /^(?:ele|ela|mouse|cursor|ponteiro|pointer|over|até|sobre|cima(?: .*)?)$/iu.test(label)
    )
      return null;
    return exactDesktopCommand(pt ? `Aponte no botão ${label}` : `Point to ${label}`, focusApp);
  }
  const pointing = text.replace(
    /^((?:(?:doug|por favor),? )?apont[ae] (?:uma vez )?(?:com o mouse )?)(?:para |pra |pro botão )(?!o botão\b|(?:botão|ele|ela|isso|isto|clicar|clique|clica|click|apontar|mover|não|nao|nunca)(?:[ ,.?!]|$))/iu,
    "$1em ",
  );
  if (pointing !== text) {
    const pointed = exactDesktopCommand(pointing, focusApp);
    return pointed?.do === "point" ? pointed : null;
  }
  const guide = nfc(text).replace(/[.!]$/u, "").replace(noClick, "");
  const target = voiceGuideTarget(guide);
  if (!target) return null;
  const button = /^(?:(?:o )?botão (.+)|(?:the )?(.+) button(?: is)?)$/iu.exec(target);
  const label = button ? nameOf(button[1] ?? button[2] ?? "", 100) : null;
  if (!label && /\b(?:botão|button)\b/iu.test(target)) return null;
  return {
    do: "point" as const,
    app: focusApp,
    guide: label ? `button ${label}` : guide,
    why: /show me where/iu.test(guide)
      ? `You asked for guidance in ${focusApp}. Point once without clicking.`
      : `Você pediu ajuda em ${focusApp}. Apontar uma vez, sem clicar.`,
  };
}

export function spokenDesktopCommand(text: string, focusApp?: string) {
  return spokenDesktopCommandInner(text, focusApp, false);
}

// Only whole commands. Launching and scrolling still require the owner's
// approval card. A folder, URL or a second action goes to the conversation.
function navigation(text: string, focusApp: string) {
  if (!validVoiceApp(focusApp)) return null;
  const request = text.replace(lead, "").replace(/\.$/u, "");
  const scroll = /^(?:rol[ae] (?:a (?:página|tela) )?(?:para |pra )?(baixo|cima)|scroll (down|up))$/iu.exec(request);
  if (scroll) {
    const direction = /^(?:baixo|down)$/iu.test(scroll[1] ?? scroll[2] ?? "") ? "down" : "up";
    return {
      do: "scroll" as const,
      app: focusApp,
      direction,
      why: scroll[1] ? `Você pediu para rolar em ${focusApp}.` : `You asked to scroll in ${focusApp}.`,
    };
  }
  const launch =
    /^(?:abr[ae] (?:o |a )?(?:app |aplicativo )?|open (?:the )?(?:app )?)(Calculadora|Calculator|Agenda|Calendar|Notas|Notes|Notepad|Bloco de Notas|TextEdit|Finder|Arquivos|Files|Editor|Mail|Outlook|Slack|Excel|Word|Spotify)$/iu.exec(
      request,
    );
  const app = launch?.[1];
  if (!app) return null;
  return {
    do: "open" as const,
    app,
    why: englishCommand(text) ? `You asked to open ${app}.` : `Você pediu para abrir ${app}.`,
  };
}

export function desktopReceipt(
  message: Message,
  approval: Approval,
  sent: unknown,
  outcome?: "unconfirmed" | "refused",
) {
  const action = outcome ? approval.params.do : sent;
  if (
    !ownTyped(message) ||
    !message.authorUserId ||
    message.meta.via !== "call" ||
    !message.meta.liveSessionId ||
    message.meta.desktopUtterance !== true ||
    approval.status !== (outcome === "refused" ? "refused" : "approved") ||
    (outcome === "refused" && approval.reason?.trim()) ||
    (outcome && sent !== undefined) ||
    approval.tool !== "apps_act" ||
    approval.connectionId ||
    !approval.toolUseId.startsWith("desktop_") ||
    approval.decidedByUserId !== message.authorUserId ||
    approval.channelId !== message.channelId ||
    !approval.approvers?.personal ||
    !approval.approvers.required ||
    !approval.params.personalMachineId ||
    (action !== "open" && !approval.params.ref) ||
    (action !== "point" && action !== "click" && action !== "scroll" && action !== "open") ||
    action !== approval.params.do
  )
    return null;
  const command = directDesktopInput(message);
  if (command?.do !== action) return null;
  if (command.do === "open" && approval.params.app !== command.app) return null;
  if (command.do === "scroll" && approval.params.direction !== command.direction) return null;
  const english = englishCommand(message.body);
  if (outcome === "refused") return english ? "Request declined." : "Pedido recusado.";
  if (outcome === "unconfirmed")
    return english
      ? "I couldn't confirm the action. Check the app before trying again."
      : "Não consegui confirmar a ação. Confira o app antes de repetir.";
  if (sent === "open") return english ? "I sent the launch request." : "Enviei o pedido de abertura.";
  if (sent === "scroll") return english ? "I sent the scroll request." : "Enviei o pedido de rolagem.";
  if (sent === "point") return english ? "I pointed without clicking." : "Apontei sem clicar.";
  return english ? "I sent the click." : "Enviei o clique.";
}

export const desktopCommandTopic = (sessionId: string) => `desktop-command:${sessionId}`;

export function reviewedDesktopCommand(message: Message) {
  const { desktopRequestId, liveSessionId, desktopFocus, via, desktopUtterance } = message.meta;
  if (
    !ownTyped(message) ||
    !message.authorUserId ||
    message.threadId ||
    via !== "call" ||
    desktopUtterance !== true ||
    typeof desktopFocus !== "string" ||
    typeof desktopRequestId !== "string" ||
    typeof liveSessionId !== "string" ||
    !/^[a-f0-9-]{36}$/iu.test(desktopRequestId) ||
    !/^[a-f0-9-]{36}$/iu.test(liveSessionId) ||
    !spokenDesktopCommand(message.body, desktopFocus)
  )
    return null;
  return {
    sessionId: liveSessionId,
    requestId: desktopRequestId,
    owner: message.authorUserId,
    unavailable: englishCommand(message.body)
      ? "I couldn't identify one available control. Check the app and the exact label."
      : "Não encontrei um controle único disponível. Confira o app e o nome exato.",
  };
}

/** Syntax only. The caller still needs both native tools for the message author. */
export function directDesktopInput(message: Message) {
  if (!ownTyped(message) || !message.authorUserId || message.threadId) return null;
  const body = message.body;
  if (!body) return null;
  const { meta } = message;
  if (meta.desktopFocus !== undefined && (meta.via !== "call" || typeof meta.desktopFocus !== "string")) return null;
  if (meta.planMode || meta.callSummary || meta.background || meta.routineBrief || meta.artifacts || meta.replyTo)
    return null;
  if (meta.via || meta.liveSessionId) {
    if (meta.via !== "call" || !meta.liveSessionId || meta.desktopUtterance !== true) return null;
  }
  if (meta.via === "call" && typeof meta.desktopFocus === "string") {
    return spokenDesktopCommandInner(body, meta.desktopFocus, false) ?? navigation(body, meta.desktopFocus);
  }
  // Fast early-exit for ordinary chat messages that cannot match an explicit desktop command.
  if (body.length > 200 || !exactCommandLead.test(body)) return null;
  return exactDesktopCommandInner(body, undefined, false);
}

export function directDesktopCall(message: Message, tools: readonly ToolDefinition[]) {
  const input = directDesktopInput(message);
  if (!input) return null;
  const supports = (name: string) =>
    tools.find((tool) => tool.name === name && !tool.connectionId && tool.ownerUserId === message.authorUserId);
  const action = supports("apps_act");
  if (
    !action ||
    !supports("apps_read") ||
    !Object.hasOwn(
      action.inputSchema.properties ?? {},
      input.do === "point" ? "guide" : input.do === "scroll" ? "direction" : input.do === "open" ? "app" : "button",
    )
  )
    return null;
  return { id: `desktop_${crypto.randomUUID()}`, name: "apps_act", input };
}

/**
 * Words that turn a pointing request into a correction, a condition, a second action or a refusal. A transcript with
 * any of them is never sent ahead of the voice's own delegation.
 */
const hesitation =
  /(?:^|[\s,;:!?…–—-])(?:n[aã]o|nem|nunca|not|never|don['’]?t|do not|no wait|wait|hold on|actually|instead|rather|i mean|cancel\w*|stop|pare|esper[ae]|pera|aguard[ae]|esquece|deixa|ali[aá]s|melhor|digo|quer dizer|ou|or|e|and|mas|but|then|depois|antes|também|also|se|if|quando|when|clic\w*|cliqu\w*|click\w*|apert\w*|pression\w*|press|tap|aplic\w*|apply)(?=[\s,.;:!?…–—-]|$)/iu;

/**
 * A final transcript that may go to the desktop before the voice's response ends: only an unequivocal point on the
 * pinned app (never a click, which keeps waiting for the voice's delegation), one sentence, no correction, no
 * condition, no second action. Anything else waits for the delegation as before.
 */
export function anticipatedDesktopPoint(text: string, focusApp: string) {
  const said = text.trim();
  if (!said || said.length > 160 || said !== nfc(said).replace(/\s+/gu, " ")) return null;
  // `said` is already trimmed, NFC-normalized and space-collapsed above.
  if (negativeAction.test(said) || ambiguousNormalized(said, said)) return null;
  const command = spokenDesktopCommandInner(said, focusApp, true);
  if (command?.do !== "point" || command.app !== focusApp) return null;
  const core = said
    .replace(lead, "")
    .replace(courteousEnd, "")
    .replace(noClick, "")
    .replace(/[.!]$/u, "")
    .replace(/^(?:apont[ae]|point (?:to|at))\b/iu, "");
  const label = /^button (.+)$/u.exec(command.guide)?.[1];
  const unquoted = label ? core.replace(label, "") : core;
  if (/[,;:.!?…"“”]/u.test(unquoted) || hesitation.test(unquoted)) return null;
  return command;
}

/** A local transcript may propose navigation on the pinned app. The desktop independently
 * checks the actual button label, the approval id and whether automatic mode is still armed. */
export function localDesktopCommand(text: string, focusApp: string) {
  const point = anticipatedDesktopPoint(text, focusApp);
  if (point) return point;
  const nav = navigation(text, focusApp);
  if (nav) return nav;
  if (
    !/^(?:(?:doug|please|por favor),? )?(?:(?:clica|clique) (?:no botão |em |no )|click (?:on )?(?:the )?)[\p{L}]+(?: [\p{L}]+)?\.?$/iu.test(
      text,
    )
  )
    return null;
  const command = exactDesktopCommand(text, focusApp);
  return command?.do === "click" && command.app === focusApp && navigationButton(command.button) ? command : null;
}
