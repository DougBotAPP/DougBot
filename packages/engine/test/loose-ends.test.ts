import { describe, expect, test } from "bun:test";
import {
  answerCheckAt,
  asksLeaveForTheRequest,
  awaitsAnother,
  claimsTheAct,
  givesUp,
  looseEndLeft,
  looseEndsSaid,
  promisedAt,
  promiseIn,
  promiseLabel,
  promiseNote,
} from "../src/loose-ends";

/** What a turn leaves undone, read in code (docs/adr/doug-0235-loose-ends-read-in-code.md). */

const facts = (over: Partial<Parameters<typeof looseEndLeft>[1]> = {}) => ({
  tried: [] as string[],
  executed: over.tried?.length ?? 0,
  instinct: true,
  ...over,
});

describe("a promise the reply ends on", () => {
  test.each([
    "Rodei o lint; vou corrigir agora.",
    "Vou conferir com o time e te aviso.",
    "Entendi o problema. Vou verificar os pedidos de ontem e já te mando o resumo.",
    "O deploy está rodando, te aviso quando terminar.",
    "Já volto com o resultado.",
    "Estou montando a planilha agora.",
    "Vou montar o rascunho agora. Quando você aprovar, eu publico.",
    "Vou rodar o teste de carga. Deve levar uns dez minutos.",
    "Combinado, te lembro amanhã às 9h.",
    "Pedi para o financeiro. Te retorno assim que o Bruno responder.",
    "Fico de olho nos pedidos de hoje.",
    "Aguarde um pouco, por favor.",
    "Confiro os números amanhã cedo.",
    "I found the failing test. I'll fix it now.",
    "Let me check the logs and get back to you.",
    "The build is running, I'll let you know when it finishes.",
    "I'm looking into it.",
    "One moment.",
  ])("found: %s", (reply) => expect(promiseIn(reply)).not.toBeNull());

  test.each([
    // The work is there: what came before it was narration.
    "Vou conferir o pedido. O pedido 412 foi entregue ontem às 15h.",
    "Vou corrigir agora. Pronto, corrigido: o total era 42.",
    "Let me check. The invoice was paid on Monday.",
    "Vou conferir o pedido. Se não chegou, o prazo é sexta.",
    // Theirs to start.
    "Assim que você aprovar, eu publico.",
    "Quando chegar o arquivo, vou montar o relatório.",
    "Me manda o link que eu vou conferir.",
    "Vou publicar quando você confirmar.",
    "Once you approve, I'll send it.",
    "Send me the file and I'll check it.",
    "Quer que eu monte o relatório?",
    "Vou montar os dois. Qual você prefere?",
    // Offers and courtesies.
    "Pronto, está no ar. Qualquer coisa me avisa.",
    "Está tudo certo por aqui. Se mudar algo, te aviso.",
    "Se quiser, vou montar uma versão curta.",
    "If anything changes, I'll let you know.",
    "Let me know if you need anything else.",
    // A way of working, kept by its instructions or memory.
    "Entendido, a partir de agora vou mandar os textos mais curtos.",
    "Combinado, vou ajustar o tom.",
    "Certo, vou escrever assim daqui pra frente.",
    "Got it, I'll write shorter replies from now on.",
    "I'll make sure to keep it short.",
    // Right there in the message.
    "Vou resumir abaixo:\n- vendas: 42\n- trocas: 3",
    "Te mando a planilha em anexo.",
    // Not doing it, or talking of someone else.
    "Não vou publicar sem o texto final.",
    "O Bruno vai conferir amanhã.",
    "> Vou conferir amanhã\nEssa era a frase antiga da página.",
    'Troquei o botão para "Vou conferir agora".',
    "O preço ficou em R$ 42.",
    "",
  ])("left alone: %s", (reply) => expect(promiseIn(reply)).toBeNull());

  test("what brings the agent back keeps it; a call that failed doesn't", () => {
    const said = looseEndsSaid("Vou conferir e te aviso.", "confere os pedidos de hoje");
    expect(said).toEqual(["promise"]);
    expect(looseEndLeft(said, facts())).toBe("promise");
    expect(looseEndLeft(said, facts({ tried: ["list_issues → 3 tasks"] }))).toBe("promise");
    for (const kept of [
      "follow_up → Follow-up set",
      "create_routine(Vendas) → Routine created",
      "work_in_background → Moved",
      "tell_agent(Confere os pedidos) → Sent",
      "generate_video(uma padaria) → Started",
      "mcp__dougbot__follow_up → Follow-up set",
    ])
      expect(looseEndLeft(said, facts({ tried: [kept] }))).toBeNull();
    expect(looseEndLeft(said, facts({ tried: ["follow_up → failed: At most 24 hours ahead."] }))).toBe("promise");
  });
});

describe("a promise that waits on somebody else's answer", () => {
  test.each([
    "Mandei para a Ana. Assim que ela responder, te aviso.",
    "Quando o cliente confirmar, eu te aviso aqui.",
    "Pedi o arquivo ao Bruno; assim que o Bruno mandar, vou montar o relatório.",
    "Fico de olho no retorno do fornecedor.",
    "Te aviso assim que chegar resposta.",
    "Vou acompanhar a resposta deles e te aviso.",
    "Assim que @bruno aprovar, te retorno.",
    "I asked them. I'll let you know as soon as they reply.",
    "Once Ana confirms, I'll update you.",
    "I'll keep an eye on their response.",
  ])("found: %s", (reply) => {
    const promise = promiseIn(reply);
    expect(promise).not.toBeNull();
    expect(awaitsAnother(promise as string)).toBe(true);
  });

  test.each([
    // The reader's own answer wakes the agent when it comes.
    "Assim que você responder, te mando.",
    "Vou publicar assim que tiver a sua resposta.",
    "Com o ok, eu publico e te aviso.",
    "Quando a gente fechar o texto, te mando a versão final.",
    "Once you reply, I'll send it.",
    // A way of working, not something under way.
    "Aviso aqui só quando mudar o status.",
    // Nobody's answer: work it can do, or look at, now.
    "O deploy está rodando, te aviso quando terminar.",
    "Vou conferir e te aviso.",
  ])("not waiting on another: %s", (reply) => {
    const promise = promiseIn(reply);
    expect(promise !== null && awaitsAnother(promise)).toBe(false);
  });

  test("looked for three hours on, only in the person's day", () => {
    const zone = "America/Sao_Paulo";
    const local = (at: string) =>
      new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }).format(
        answerCheckAt(new Date(at), zone),
      );
    expect(local("2026-03-10T14:00:00Z")).toBe("2026-03-10 14:00"); // asked at 11:00
    expect(local("2026-03-10T19:30:00Z")).toBe("2026-03-10 19:30"); // 16:30, the last look of the day
    expect(local("2026-03-10T20:00:00Z")).toBe("2026-03-11 09:00"); // 17:00: 20:00 is past it
    expect(local("2026-03-11T02:00:00Z")).toBe("2026-03-11 09:00"); // 23:00: before dawn, the same morning
    expect(local("2026-03-11T06:00:00Z")).toBe("2026-03-11 09:00"); // 03:00
  });
});

describe("when it promised to be back", () => {
  // Tuesday, 14:20 in São Paulo.
  const now = new Date("2026-03-10T17:20:00Z");
  const zone = "America/Sao_Paulo";
  const local = (text: string) => {
    const due = promisedAt(text, now, zone);
    if (!due) return null;
    const at = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "short" }).format(
      due.at,
    );
    return `${at}${due.waits ? "" : " (does it now)"}`;
  };

  test.each([
    ["Te aviso às 16h.", "2026-03-10 16:00"],
    ["Volto às 15:30 com os números.", "2026-03-10 15:30"],
    ["Vou conferir amanhã às 9h e te aviso.", "2026-03-11 09:00"],
    ["Te lembro amanhã.", "2026-03-11 09:00"],
    ["Confiro os números amanhã cedo.", "2026-03-11 09:00"],
    ["Te mando amanhã ao meio-dia.", "2026-03-11 12:00"],
    ["Te retorno até o fim do dia.", "2026-03-10 18:00"],
    ["Em 2 horas te mando o resumo.", "2026-03-10 16:20"],
    ["Volto em uma hora e meia.", "2026-03-10 15:50"],
    // Said in the afternoon with no day: tomorrow's.
    ["Te aviso às 9h.", "2026-03-11 09:00"],
    ["I'll check at 4pm.", "2026-03-10 16:00"],
    ["I'll get back to you tomorrow morning.", "2026-03-11 09:00"],
    // How long work it can do now takes: it does it now.
    ["Te mando em 10 minutos.", "2026-03-10 14:30 (does it now)"],
    ["Te aviso em 10 a 15 minutos.", "2026-03-10 14:35 (does it now)"],
    ["Volto em meia hora.", "2026-03-10 14:50 (does it now)"],
    ["Vou montar a planilha até às 18h.", "2026-03-10 18:00 (does it now)"],
  ])("%s", (said, when) => expect(local(said)).toBe(when));

  test.each([
    "Vou conferir e te aviso.",
    "Te aviso ainda hoje.",
    // Past a return's reach: a reminder or a routine's.
    "Te lembro na sexta às 10h.",
    "Te mando amanhã à tarde.",
    "Volto na semana que vem.",
    "Te mando dia 15.",
    // The time of what it speaks of.
    "Vou conferir o post das 18h.",
    "Vou agendar o post para as 18h.",
    // Already past, and today's.
    "Te aviso hoje às 9h.",
    // Passed a short while ago: a slip, not tomorrow's.
    "Volto às 11:20 com o resultado.",
    "Te retorno às 14h.",
  ])("no moment: %s", (said) => expect(local(said)).toBeNull());

  test("its note carries its own words, its label stays short", () => {
    const sentence = `Vou conferir ${"os pedidos ".repeat(40)}amanhã às 9h.`;
    expect(promiseNote("Te aviso às 16h.")).toContain('"Te aviso às 16h."');
    expect(promiseNote(sentence).length).toBeLessThan(600);
    expect(promiseLabel("Te aviso às 16h.")).toBe("Te aviso às 16h");
    expect(promiseLabel(sentence).length).toBeLessThanOrEqual(80);
  });
});

describe("giving up with nothing tried", () => {
  test.each([
    "Não consigo acessar esse site.",
    "Infelizmente não tenho acesso ao Instagram da loja.",
    "Não tenho como abrir links por aqui.",
    "Não posso acessar a planilha.",
    "I can't access that page.",
    "I don't have access to your calendar.",
    "I'm unable to open the file.",
  ])("found: %s", (reply) => {
    expect(givesUp(reply)).toBe(true);
    expect(looseEndLeft(looseEndsSaid(reply, "vê isso pra mim"), facts())).toBe("untried");
    // It only looked for a tool: still nothing tried.
    expect(looseEndLeft(["untried"], facts({ tried: ["ToolSearch(instagram) → none"] }))).toBe("untried");
  });

  test.each([
    "Não consigo te passar a senha da conta.",
    "Não tenho acesso às conversas privadas de outras pessoas.",
    "Não posso publicar sem a sua aprovação.",
    "Não consigo garantir que chega na sexta.",
    "Não consigo abrir o arquivo: não veio nenhum anexo na mensagem.",
    "Não posso gerar esse tipo de imagem.",
    "I can't tell which one is better.",
    "I can't share the password.",
    "O site abriu normal. A página de preços lista três planos.",
    "O cliente não consegue acessar o painel desde ontem.",
    `Comparei os três planos.\n\n${"O plano médio cobre o que vocês usam. ".repeat(20)}\n\nNão consigo ver o histórico de 2024.`,
  ])("left alone: %s", (reply) => expect(givesUp(reply)).toBe(false));

  test("once anything was tried, its word stands", () => {
    expect(looseEndLeft(["untried"], facts({ tried: ["web_fetch(https://loja.example) → failed: 403"] }))).toBeNull();
    // More calls than the ones read: something was tried.
    expect(looseEndLeft(["untried"], facts({ tried: [], executed: 3 }))).toBeNull();
  });
});

describe("an act it says it did and no call did", () => {
  test.each([
    ["manda o relatório pro cliente", "Pronto, enviei o relatório."],
    ["envia o convite para a Ana", "O convite foi enviado."],
    ["publica o post de hoje", "Publicado! O post está publicado no perfil."],
    ["marca a reunião com a Ana na quinta", "Marquei a reunião para quinta às 10h."],
    ["cria uma tarefa pro Bruno revisar o site", "Criei a tarefa e coloquei o Bruno nela."],
    ["muda o prazo do cartão", "Atualizei o prazo do cartão."],
    ["anota que o cliente prefere azul", "Anotado!"],
    ["send the invoice to Ana", "Done, I've sent the invoice."],
  ])("found: %s / %s", (request, reply) => {
    expect(claimsTheAct(reply, request)).toBe(true);
    expect(looseEndLeft(looseEndsSaid(reply, request), facts())).toBe("unbacked");
    // Reading did nothing of it; a call that could have, stands for it.
    expect(looseEndLeft(["unbacked"], facts({ tried: ["search_context(relatório) → 2 found"] }))).toBe("unbacked");
    expect(looseEndLeft(["unbacked"], facts({ tried: ["Bash(./enviar.sh) → ok"] }))).toBeNull();
    expect(looseEndLeft(["unbacked"], facts({ tried: ["send_dm(Oi) → Sent"] }))).toBeNull();
  });

  test.each([
    // Told what happened before, or by someone.
    ["manda o relatório pro cliente", "Já enviei ontem às 15h."],
    ["manda o relatório pro cliente", "O relatório foi enviado às 15h."],
    ["o relatório foi enviado?", "Sim, enviei o relatório."],
    ["send the invoice to Ana", "I already sent it yesterday."],
    // The thing is the message itself.
    ["cria uma mensagem de boas-vindas", "Criei a mensagem:\n\n> Oi! Que bom ter você aqui."],
    ["avisa o time da reunião", "Avisei: @ana @bruno reunião às 15h."],
    ["manda o resumo da semana", "Enviei o resumo acima."],
    ["cria a planilha de custos", "Criei a planilha:\n| item | valor |\n| --- | --- |\n| frete | 42 |"],
    // It says it didn't.
    ["publica o post de hoje", "Não publiquei: falta a imagem."],
    // Another thing than what was asked.
    ["qual é o prazo do cartão?", "O prazo é sexta."],
    ["resume essa conversa", "O Bruno enviou o contrato e a Ana aprovou."],
  ])("left alone: %s / %s", (request, reply) => expect(claimsTheAct(reply, request)).toBe(false));
});

describe("asking leave for what was just asked", () => {
  test.each([
    ["corrige o bug do login", "Achei: o campo aceita vazio. Quer que eu corrija?"],
    ["monta a planilha de custos", "Entendi. Quer que eu monte a planilha agora?"],
    ["organiza as pastas do projeto", "São 42 arquivos soltos. Posso começar?"],
    ["faz um resumo da reunião de hoje", "Achei a gravação. Posso fazer o resumo?"],
    ["fix the header on mobile", "Found it: the padding is wrong. Want me to fix it?"],
    ["atualiza o documento com os números novos", "Tenho os números. Posso seguir?"],
  ])("found: %s / %s", (request, reply) => {
    expect(asksLeaveForTheRequest(reply, request)).toBe(true);
    expect(looseEndLeft(looseEndsSaid(reply, request), facts())).toBe("leave");
    // Set to always ask, or out of instinct mode: the question stands.
    expect(looseEndLeft(["leave"], facts({ instinct: false }))).toBeNull();
    // After it made something, the question is about what comes next.
    expect(looseEndLeft(["leave"], facts({ tried: ["edit_spreadsheet(custos) → Saved"] }))).toBeNull();
  });

  test.each([
    // What always waits for the person.
    ["publica o post de hoje", "Está pronto. Quer que eu publique?"],
    ["apaga as pastas antigas", "Achei 12 pastas. Posso apagar?"],
    ["compra o domínio", "Está disponível. Posso comprar?"],
    // An extra, another thing, or a choice.
    ["monta a planilha de custos", "Montei. Quer que eu monte também a versão mensal?"],
    ["monta o roteiro do vídeo", "Roteiro pronto na pasta. Quer que eu monte o cronograma?"],
    ["corrige o bug do login", "Quer que eu corrija no site ou no app?"],
    // Asked to be asked, for a plan, or only a question.
    ["me mostra antes de mudar o texto", "Achei três trechos. Quer que eu mude?"],
    ["faz um plano para a semana", "Segunda, texto. Terça, arte. Posso seguir?"],
    ["quanto custa trocar o banner?", "Uma hora de trabalho. Quer que eu troque?"],
    ["só me diz o que está errado", "O campo aceita vazio. Quer que eu corrija?"],
    // No question of leave.
    ["corrige o bug do login", "Qual navegador você usou?"],
    ["corrige o bug do login", "Corrigido."],
  ])("left alone: %s / %s", (request, reply) => expect(asksLeaveForTheRequest(reply, request)).toBe(false));
});

test("a finished reply leaves nothing open", () => {
  for (const [request, reply] of [
    ["quanto vendemos ontem?", "Vendemos R$ 4.200 ontem, 12% a mais que na terça passada."],
    ["corrige o bug do login", "Corrigido: o campo recusa vazio e o teste cobre os dois casos."],
    ["oi", "Oi! Tudo certo por aqui."],
    ["obrigado!", "De nada!"],
    ["resume o contrato", "O contrato vale por 12 meses, renova sozinho e a multa é de 10%."],
  ] as const)
    expect(looseEndsSaid(reply, request)).toEqual([]);
});
