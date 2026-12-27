import { foldDisguised, type MailSummary } from "@dougbot/adapters";
import { carriesCredential, SECRET_WORDS } from "../tool-detail";

interface MailAttention {
  topic: "replies" | "opportunities" | "next" | "blocked";
  urgent: boolean;
  pt: string;
  en: string;
  key?: string;
  rank: number;
}

const words = (s: string) =>
  foldDisguised(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

// A push can be read on a locked screen. Never quote a subject, snippet, address or PR title.
// Only a short first name from a name-shaped display field may identify a correspondent.
export function senderName(name: string) {
  if (name.length > 80 || SECRET_WORDS.test(name)) return;
  const first = /^(\p{Lu}\p{Ll}{1,19})(?: (?:da|de|do|dos|das|[-|]|\p{Lu}\p{L}{0,19}))*$/u.exec(name)?.[1];
  if (first && !/^(?:cliente?|customer|vip|ignore|click|clique|admin|suporte|support|security|github)$/i.test(first))
    return first;
}

function github(subject: string, snippet: string): MailAttention | null {
  const reply = /^re\s*:/i.test(subject);
  const title = subject.replace(/^re\s*:\s*/i, "");
  const repo = /^\[([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_-]{0,39})\]/i.exec(title)?.[1];
  const body = words(snippet);
  const event = words(title.replace(/^\[[^\]]+\]\s*/, ""));
  const tag = /\(pr #([1-9]\d{0,8})\)$/.exec(event);
  // A PR title is repeated on each reply. It isn't the activity that generated the email.
  const text = tag && reply ? body : `${event} ${body}`;
  // A plain (#123) is also how GitHub labels issues. Require separate PR evidence.
  const number =
    tag?.[1] ??
    /\b(?:pr|pull request)\s*#([1-9]\d{0,8})\b/.exec(event)?.[1] ??
    (/\b(?:pull request|requested your review)\b/.test(body) ? /\(#([1-9]\d{0,8})\)$/.exec(title)?.[1] : undefined) ??
    (repo && /\b(?:opened|updated|reviewed|approved) (?:a )?(?:pr|pull request) #([1-9]\d{0,8})\b/.exec(body)?.[1]);
  if (!number || /\b(?:issue|discussion) #\d+|\b(?:workflow run|dependabot digest)\b/.test(event)) return null;
  if (
    /^(?:closed|merged|resolved|draft)\b/.test(event) ||
    /\b(?:closed|merged|resolved|converted to draft|marked as draft)\b/.test(body) ||
    /\b(?:pr|pull request) #\d+ (?:was |is )?(?:merged|closed|resolved)\b/.test(event)
  )
    return null;

  const safeRepo = repo && !carriesCredential(repo) && !SECRET_WORDS.test(repo) && !/\d{6}/.test(repo) ? repo : null;
  const pr = `PR #${number}${safeRepo ? ` (${safeRepo})` : ""}`;
  function notice(
    action: string,
    rank: number,
    pt: string,
    en: string,
    topic: MailAttention["topic"] = "next",
  ): MailAttention {
    // The opening shares its identity with noteGitHubPull. Later actions remain distinct.
    const identity = ["github", safeRepo?.toLowerCase(), Number(number)];
    if (action !== "open") identity.push(action);
    return {
      topic,
      urgent: false,
      rank,
      pt,
      en,
      ...(safeRepo ? { key: JSON.stringify(identity) } : {}),
    };
  }
  if (/\b(?:requested changes|changes requested|pediu alteracoes)\b/.test(text))
    return notice(
      "changes",
      95,
      `Pediram alterações no ${pr}. Confira a revisão no GitHub.`,
      `Changes requested on ${pr}. Check the review on GitHub.`,
      "blocked",
    );
  if (
    /\b(?:requested your review|requested a review from you|asked you to review|your review was requested|pediu sua revisao)\b/.test(
      text,
    )
  )
    return notice(
      "review",
      90,
      `Pediram sua revisão do ${pr} no GitHub.`,
      `Your review was requested on ${pr} on GitHub.`,
    );
  if (/\b(?:review requested|requested (?:a )?review|ready for review|pronto para revisao)\b/.test(text))
    return notice("ready", 80, `O ${pr} está pronto para revisão no GitHub.`, `${pr} is ready for review on GitHub.`);
  if (/\b(?:approved this pull request|approved the pull request|approved pr|aprovou o pr)\b/.test(text))
    return notice("approved", 40, `O ${pr} recebeu uma aprovação no GitHub.`, `${pr} received an approval on GitHub.`);
  if (
    /\b(?:reviewed|left a review|submitted a review|updated|pushed|added a commit|new commits?|atualizou)\b/.test(text)
  )
    return notice(
      "update",
      45,
      `Há uma atualização no ${pr}. Confira as mudanças no GitHub.`,
      `There's an update to ${pr}. Check the changes on GitHub.`,
    );
  // Actual review notifications often start with Re:. A reply alone says nothing about a new PR.
  if (reply || /\b(?:commented|replied|mentioned you)\b/.test(body)) return null;
  if ((repo && tag) || /\b(?:opened|created|abriu|aberto)\b/.test(text))
    return notice(
      "open",
      75,
      `Abriram o ${pr} no GitHub. Quer que eu revise as mudanças?`,
      `${pr} was opened on GitHub. Would you like me to review the changes?`,
    );
  return null;
}

const marketing =
  /\b(?:newsletter|unsubscribe|descadastr[ae]r?|cancelar inscricao|opt out|view in browser|promocao|oferta (?:exclusiva|por tempo limitado)|cupom|compre agora|black friday|limited time|special offer|shop now|free trial|quote of the day)\b|\d+% (?:off|de desconto)\b/;
const resolved =
  /\b(?:resolvid[oa]|chamado encerrado|ja respondi|nao precisa responder|sem necessidade de resposta|pode desconsiderar|resolved|ticket closed|already replied|no (?:reply|response|action) (?:needed|required)|please disregard|out of office|resposta automatica|automatic reply)\b/;
const request =
  /[?？]|\b(?:podem?|poderiam?|conseguem?|por favor|precis(?:o|amos) (?:de|que)|aguard(?:o|amos) (?:seu |sua |um |uma )?(?:retorno|resposta)|me avise|solicitacao|please|can you|could you|would you|need your|waiting for (?:your|a) (?:response|reply)|(?:reply|response|action) (?:needed|required))\b/;
const dueBy =
  /\b(?:ate (?:hoje|amanha|segunda|terca|quarta|quinta|sexta|sabado|domingo)|by (?:today|tomorrow|eod|end of day|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b|\b(?:ate (?:as? )?|by )\d/;
const urgent =
  /\b(?:urgente?|urgencia|asap|imediatamente|immediately|ainda hoje|ate hoje|vence hoje|prazo (?:e |para )?hoje|due today|by today|by eod|by end of day|overdue)\b/;

/** Classify a single incoming summary. The mailbox scan owns access, threading and reminders. */
export function mailAttention(message: MailSummary): MailAttention | null {
  const sender = message.from?.address.trim().toLowerCase();
  const folder = words(message.folder ?? "");
  if (
    !sender ||
    message.promotional ||
    /(?:^|\/)(?:spam|junk(?: e-?mail)?|drafts?|sent(?: mail| items)?|trash|category_promotions|promotions)$/.test(
      folder,
    )
  )
    return null;
  const subject = message.subject.slice(0, 512).trim();
  const snippet = message.snippet.slice(0, 512);
  if (/^(?:notifications|noreply)@github\.com$/.test(sender)) return github(subject, snippet);
  if (
    /^(?:no[-_]?reply|do[-_]?not[-_]?reply|mailer-daemon|newsletter|marketing|promotions?|notifications@github\.com)(?:[+@.-])/.test(
      sender,
    )
  )
    return null;

  const name = message.from?.name?.trim() ?? "";
  const text = words(`${subject} ${snippet}`.replace(/https?:\/\/\S+|<[^>]*>/gi, " "));
  if (
    /^(?:re|res|fw|fwd|enc)\s*:/i.test(subject) ||
    marketing.test(text) ||
    resolved.test(text) ||
    /\b(?:verification code|codigo de verificacao|one[- ]time (?:password|code)|reset your password|redefinir sua senha)\b/.test(
      text,
    )
  )
    return null;

  const quote = /\b(?:orcamento|cotacao|quote|quotation|pricing|price estimate|presupuesto|cotizacion)\b/.test(text);
  const proposal = /\b(?:proposta|proposal|propuesta)\b/.test(text);
  const purchase = /\b(?:quero comprar|quiero comprar|want to buy)\b/.test(text);
  const correspondent = words(`${name.slice(0, 80)} ${sender}`);
  const customer = /\b(?:cliente?|customer)\b/.test(correspondent);
  const marked =
    message.flagged || (message.unread && message.important) || /^(?:important|starred|priority)$/.test(folder);
  const important =
    /\bvip\b/.test(correspondent) || /\b(?:importante?|prioridade|prioritari[oa]|priority|vip)\b/.test(text);
  const blocked =
    /\b(?:bloquead[oa]|sem acesso|nao consigo acessar|blocked|locked out|can't access|cannot access)\b/.test(text);
  const approval =
    /\b(?:aprovar|aprovacao pendente|sua aprovacao|approve|your approval|approval (?:needed|required))\b/.test(text);
  const confirmation =
    /\b(?:(?:pode|poderia|consegue) confirmar|favor confirmar|confirme|(?:please|can you|could you) confirm)\b/.test(
      text,
    );
  const asked = request.test(text) || confirmation;
  // "Até amanhã" can simply be a sign-off. Pair relative dates with a requested action.
  const due =
    /\b(?:prazo|vence|vencimento|deadline|due (?:by|on|today|tomorrow))\b/.test(text) ||
    (dueBy.test(text) &&
      (asked || approval || quote || proposal || /\b(?:responda|envie|reply|submit|send)\b/.test(text)));
  const now = urgent.test(text) && !/\b(?:nao (?:e )?urgente|sem urgencia|not urgent|no rush)\b/.test(text);
  const needsReply = marked || asked || approval || (message.unread && (important || now || due || customer));
  if (!needsReply && !quote && !proposal && !purchase && !blocked) return null;

  const first = senderName(name);
  const ptMail = first ? `O e-mail de ${first}` : customer ? "Um e-mail de cliente" : "Um e-mail";
  const enMail = first ? `The email from ${first}` : customer ? "A customer email" : "An email";
  const boost = (due ? 15 : 0) + (marked ? 15 : 0) + (customer || important ? 10 : 0);
  function notice(topic: MailAttention["topic"], score: number, pt: string, en: string): MailAttention {
    const rank = now ? 100 : Math.min(95, score + boost);
    return { topic, urgent: now, rank, pt: `${ptMail} ${pt}`, en: `${enMail} ${en}` };
  }
  if (blocked)
    return notice(
      "blocked",
      80,
      "relata um bloqueio. Confira o que falta para resolver.",
      "reports a blocker. Check what's needed to resolve it.",
    );
  if (quote || proposal) {
    const about = quote ? "um orçamento" : "uma proposta";
    const aboutEn = quote ? "a quote" : "a proposal";
    return notice(
      "opportunities",
      70,
      `trata de ${about}. Confira o prazo e os valores antes de responder.`,
      `is about ${aboutEn}. Check the timing and pricing before replying.`,
    );
  }
  if (purchase)
    return notice(
      "opportunities",
      70,
      "indica interesse em uma compra. Confira as condições antes de responder.",
      "expresses interest in buying. Check the terms before replying.",
    );
  if (approval)
    return notice(
      "replies",
      70,
      "menciona uma aprovação. Confira os detalhes antes de decidir.",
      "mentions an approval. Review the details before deciding.",
    );
  if (confirmation)
    return notice(
      "replies",
      60,
      due
        ? "pede uma confirmação com prazo. Confira se dá tempo de responder."
        : "pede uma confirmação. Confira os detalhes antes de responder.",
      due
        ? "asks for confirmation by a deadline. Check if you can reply in time."
        : "asks for confirmation. Check the details before replying.",
    );
  if (due)
    return notice(
      "replies",
      60,
      "menciona um prazo. Confira se dá tempo de atender ao pedido.",
      "mentions a deadline. Check whether you can meet it.",
    );
  if (asked)
    return notice(
      "replies",
      50,
      "parece pedir uma resposta. Quer que eu prepare um rascunho?",
      "looks like it needs a reply. Would you like me to draft one?",
    );
  if (marked)
    return notice(
      "replies",
      40,
      "está sinalizado. Confira se precisa responder.",
      "is flagged. Check whether it needs a reply.",
    );
  if (now)
    return notice(
      "replies",
      60,
      "indica urgência. Confira se precisa responder agora.",
      "signals urgency. Check whether it needs a reply now.",
    );
  return notice(
    "replies",
    40,
    "ainda não foi lido. Quer que eu veja se precisa de resposta?",
    "is still unread. Would you like me to check if it needs a reply?",
  );
}
