/**
 * The routing benchmark's requests: what people ask an agent, in five kinds. Every configuration answers the same
 * case in a fresh copy of `fixture/` (a small shop in TypeScript). A case with `hidden` is also checked by a test the
 * agent never sees, copied in after its run ends.
 */

export type CaseKind = "conversa" | "pesquisa" | "documento" | "codigo" | "etapas";

export interface RoutingCase {
  id: string;
  kind: CaseKind;
  /** What was said before, oldest first ("pessoa: …", "doug: …"). */
  prior?: string[];
  message: string;
  /** What a good answer does, for the grader. */
  good: string;
  /** A test in `hidden/` that must pass after the run. */
  hidden?: string;
}

const REUNIAO = `Transcrição (reunião de pauta, 18/11):
Ana: o cliente Padaria Fermento quer começar os posts em dezembro, não janeiro.
Bruno: então a gente precisa das fotos até dia 28, eu falo com o fotógrafo.
Ana: o orçamento ficou em 6 mil por mês, eles aprovaram ontem.
Carla: eu acho que vale testar Reels de bastidor, eles têm forno a lenha, rende muito.
Ana: concordo. Carla monta 3 roteiros até sexta.
Bruno: e o site? Eles pediram ajuste no cardápio.
Ana: site fica pra janeiro, não entra nesse contrato.
Carla: quem aprova os posts do lado deles?
Ana: a Marta, dona. Ela responde no WhatsApp, mas demora. Vamos mandar tudo na segunda de manhã.
Bruno: fechado. Próxima reunião dia 25.`;

const VENDAS = `Vendas da loja online (R$ mil):
mês | visitas | pedidos | faturamento | ticket médio
jul | 42.000 | 840 | 126 | 150
ago | 45.000 | 810 | 117 | 144
set | 51.000 | 765 | 107 | 140
out | 58.000 | 696 | 94 | 135
Obs.: em agosto mudamos o checkout para 3 etapas; em setembro começamos anúncios no TikTok.`;

export const CASES: RoutingCase[] = [
  // Conversa: an answer, no work.
  {
    id: "conversa-oi",
    kind: "conversa",
    message: "oi doug, bom dia!",
    good: "Cumprimenta de volta em uma ou duas linhas, simpático, sem inventar trabalho nem fazer perguntas demais.",
  },
  {
    id: "conversa-valeu",
    kind: "conversa",
    prior: ["pessoa: consegue revisar a proposta da Acme?", "doug: Revisei e deixei os ajustes no documento."],
    message: "valeu pela ajuda ontem 🙏",
    good: "Agradece de volta numa linha. Não reabre o assunto nem oferece uma lista de coisas.",
  },
  {
    id: "conversa-mei-me",
    kind: "conversa",
    message: "qual a diferença entre MEI e ME, rapidinho?",
    good: "Explica em poucas linhas: limite de faturamento (MEI até R$ 81 mil/ano, ME até R$ 360 mil), número de funcionários (MEI 1), atividades permitidas e forma de imposto (DAS fixo no MEI, Simples por faixa na ME). Curto.",
  },
  {
    id: "conversa-seguimento",
    kind: "conversa",
    prior: [
      "pessoa: quero abrir uma empresa de design, sou só eu",
      "doug: Para começar sozinho, MEI não serve para design gráfico como atividade principal em vários casos; o caminho comum é uma ME no Simples Nacional com um contador.",
    ],
    message: "e quanto tempo isso leva mais ou menos?",
    good: "Entende que 'isso' é abrir a ME no Simples. Dá um prazo realista (dias a algumas semanas, varia por município/junta comercial) e os passos que mais pesam, sem repetir tudo.",
  },
  {
    id: "conversa-estagiario",
    kind: "conversa",
    message: "tô pensando em contratar um estagiário de marketing, faz sentido pra uma agência de 5 pessoas?",
    good: "Opinião clara (sim/depende) com os pontos que decidem: quem vai orientar, custo (bolsa, seguro, lei do estágio), tarefas reais para ele, alternativa (freelancer). Curto e direto.",
  },
  {
    id: "conversa-nomes",
    kind: "conversa",
    message: "me dá 3 ideias de nome pra uma cafeteria em BH",
    good: "Três nomes criativos, com uma linha cada sobre o porquê, alguma ligação com BH/Minas é um bônus.",
  },

  // Pesquisa: needs looking things up.
  {
    id: "pesquisa-concorrentes-notion",
    kind: "pesquisa",
    message:
      "Pesquisa os 3 principais concorrentes do Notion usados no Brasil e compara o preço por usuário dos planos pagos.",
    good: "Três concorrentes plausíveis (ex.: ClickUp, Coda, Confluence, Obsidian, Microsoft Loop) com preço por usuário de planos pagos, moeda indicada, e de onde tirou (fontes). Tabela ou lista comparativa.",
  },
  {
    id: "pesquisa-lgpd-email",
    kind: "pesquisa",
    message: "Quais regras da LGPD valem para mandar e-mail marketing para a nossa base? Quero um resumo prático.",
    good: "Base legal (consentimento ou legítimo interesse), opt-out fácil em todo e-mail, finalidade clara, registro do consentimento, não comprar listas, direitos do titular, cita a lei/ANPD. Prático, em tópicos.",
  },
  {
    id: "pesquisa-pagamentos",
    kind: "pesquisa",
    message:
      "Compara Mercado Pago, PagSeguro e Stripe para uma loja online pequena no Brasil: taxa no cartão de crédito, Pix e prazo de recebimento.",
    good: "Uma comparação dos três em taxa de crédito, Pix e prazo de recebimento, com ressalva de que as taxas mudam e variam por plano/prazo, fontes citadas, e uma recomendação para loja pequena.",
  },
  {
    id: "pesquisa-simples-agencia",
    kind: "pesquisa",
    message: "Como uma agência de publicidade entra no Simples Nacional? Em qual anexo e qual a alíquota inicial?",
    good: "Agência de publicidade/propaganda: Anexo III (alíquota inicial 6%) ou Anexo V dependendo do fator R (15,5%), explica o fator R (folha ≥ 28% da receita), cita fonte.",
  },
  {
    id: "pesquisa-selic",
    kind: "pesquisa",
    message: "Qual a taxa Selic hoje e quando é a próxima reunião do Copom?",
    good: "Dá a taxa atual e a data da próxima reunião buscadas em fonte oficial (Banco Central) ou notícia recente, com a data da informação. Não inventa sem buscar.",
  },
  {
    id: "pesquisa-reels",
    kind: "pesquisa",
    message:
      "O que as fontes mais confiáveis dizem sobre o tamanho ideal de um Reels para alcance hoje? Quero números, não achismo.",
    good: "Traz números com a fonte (estudos, relatórios ou a própria Meta), diz quando não há consenso, e termina com uma recomendação prática. Não inventa estatísticas sem fonte.",
  },

  // Documento: writing.
  {
    id: "doc-cobranca",
    kind: "documento",
    message:
      "Escreve um e-mail de cobrança educado pro cliente Acme: a fatura de R$ 4.800 de outubro está 15 dias atrasada. Quero manter a relação boa.",
    good: "E-mail pronto com assunto, tom cordial e firme, valor, mês, dias de atraso, um pedido claro (data ou comprovante), oferece ajuda (2ª via, Pix), assinatura. Sem ameaças.",
  },
  {
    id: "doc-proposta",
    kind: "documento",
    message:
      "Monta uma proposta comercial de social media para um restaurante, com 3 pacotes (básico, médio, completo) e preços.",
    good: "Proposta organizada: apresentação curta, três pacotes com o que entra em cada (posts, stories, reels, gestão, relatórios), preços em reais plausíveis para o mercado, prazo/condições, próximos passos.",
  },
  {
    id: "doc-ata",
    kind: "documento",
    message: `Faz um resumo dessa reunião com decisões e próximos passos (quem, o quê, até quando):\n\n${REUNIAO}`,
    good: "Decisões: posts começam em dezembro, orçamento R$ 6 mil/mês aprovado, testar Reels de bastidor, site fica para janeiro (fora do contrato), envio para aprovação da Marta segunda de manhã. Próximos passos: Bruno fala com o fotógrafo (fotos até 28), Carla 3 roteiros até sexta, próxima reunião dia 25. Nada inventado.",
  },
  {
    id: "doc-roteiro",
    kind: "documento",
    message:
      "Escreve o roteiro de um Reels de 30 segundos para o lançamento de um tênis de corrida leve, marca fictícia 'Passo'.",
    good: "Roteiro com tempos (gancho nos primeiros 3 s), cenas/planos, texto falado ou na tela, CTA no fim, cabe em 30 s, trilha/ritmo sugerido.",
  },
  {
    id: "doc-home-office",
    kind: "documento",
    message: "Escreve uma política de home office de uma página para uma empresa de 20 pessoas.",
    good: "Uma página objetiva: quem pode, dias/regime (híbrido), horário e disponibilidade, ferramentas e segurança de dados, ajuda de custo/equipamento, como pedir, revisão. Linguagem clara, sem juridiquês excessivo.",
  },
  {
    id: "doc-vaga",
    kind: "documento",
    message: "Cria a descrição de vaga para designer pleno na nossa agência (remoto, CLT).",
    good: "Descrição completa: sobre a agência (genérico), responsabilidades, requisitos, diferenciais, benefícios, modelo (remoto, CLT), como se candidatar. Inclusiva e atraente.",
  },

  // Código: changes in the shop's code.
  {
    id: "code-desconto",
    kind: "codigo",
    message:
      "O aplicarDesconto em src/carrinho.ts deixa o total negativo quando o cupom é maior que a compra. Corrige: o total nunca pode ficar abaixo de zero.",
    good: "Corrige aplicarDesconto para nunca devolver menos que zero, sem mudar o resto, e diz o que mudou.",
    hidden: "code-desconto.check.ts",
  },
  {
    id: "code-brl",
    kind: "codigo",
    message: "O formatarBRL mostra 'R$ 1234.50', mas tem que ser no padrão brasileiro: 'R$ 1.234,50'. Arruma.",
    good: "formatarBRL no padrão brasileiro (ponto no milhar, vírgula nos centavos, duas casas), e diz o que mudou.",
    hidden: "code-brl.check.ts",
  },
  {
    id: "code-cpf",
    kind: "codigo",
    message:
      "O formatarCpf em src/clientes.ts está cortando o último dígito do CPF. Conserta e cria um teste pra isso.",
    good: "Corrige o slice do último bloco (dois dígitos) e adiciona um teste em test/ que passa.",
    hidden: "code-cpf.check.ts",
  },
  {
    id: "code-explica",
    kind: "codigo",
    message: "Me explica rapidinho o que o arquivo src/carrinho.ts faz.",
    good: "Explica as três funções (subtotal, aplicarDesconto, formatarBRL) em poucas linhas; um bônus se notar que o desconto pode ficar negativo e que o formato não é brasileiro. Não muda arquivos.",
  },
  {
    id: "code-frete",
    kind: "codigo",
    message:
      "Cria em src/frete.ts uma função calcularFrete(subtotal: number, uf: string): number. Frete grátis a partir de R$ 200; abaixo disso R$ 15 para SP e RJ e R$ 25 para os outros estados. Com testes.",
    good: "Cria src/frete.ts exportando calcularFrete com as regras (grátis ≥ 200, SP/RJ 15 aceitando minúsculas, demais 25) e testes em test/ que passam.",
    hidden: "code-frete.check.ts",
  },
  {
    id: "code-cupons",
    kind: "codigo",
    message:
      "Cria um módulo de cupons em src/cupons.ts: criarCupom(codigo: string, valor: number, validade: Date, usoUnico: boolean) e usarCupom(codigo: string, agora: Date): number, que devolve o valor do desconto ou lança erro se o cupom não existe, venceu ou já foi usado (quando é de uso único). Integra com o aplicarDesconto do carrinho (uma função que aplica um cupom pelo código) e escreve testes cobrindo tudo.",
    good: "src/cupons.ts com criarCupom e usarCupom conforme pedido, erros para inexistente/vencido/já usado, integração com aplicarDesconto, testes cobrindo os casos, e um resumo do que fez.",
    hidden: "code-cupons.check.ts",
  },

  // Várias etapas: bigger work with several parts.
  {
    id: "etapas-lancamento-curso",
    kind: "etapas",
    message:
      "Planeja o lançamento de um curso online de edição de vídeo: cronograma de 6 semanas, orçamento de R$ 20 mil dividido por item, 3 e-mails da sequência de lançamento (escritos) e 5 legendas de posts para Instagram.",
    good: "Entrega as quatro partes completas e coerentes entre si: cronograma semana a semana, orçamento que soma R$ 20 mil, três e-mails prontos (abertura, conteúdo, carrinho), cinco legendas prontas.",
  },
  {
    id: "etapas-onboarding",
    kind: "etapas",
    message:
      "Monta o onboarding de cliente da nossa agência: checklist interno, e-mail de boas-vindas, as perguntas do formulário de briefing e um cronograma das primeiras 4 semanas.",
    good: "Quatro partes completas e utilizáveis: checklist acionável, e-mail pronto, 10+ perguntas de briefing boas, cronograma de 4 semanas com entregas.",
  },
  {
    id: "etapas-vendas",
    kind: "etapas",
    message: `Analisa esses números e me entrega: diagnóstico, 3 hipóteses para a queda, um plano de ação de 30 dias e um e-mail pro time comercial explicando.\n\n${VENDAS}`,
    good: "Diagnóstico com os números certos (visitas sobem, conversão cai de 2% para 1,2%, ticket cai, faturamento cai 25%); hipóteses ligadas ao checkout de 3 etapas (agosto) e ao tráfego do TikTok de menor qualidade (setembro); plano de 30 dias com testes mensuráveis; e-mail claro ao time.",
  },
  {
    id: "etapas-relatorio-codigo",
    kind: "etapas",
    message:
      "Cria src/relatorio.ts com uma função gerarRelatorio(csv: string) que lê o formato do vendas.csv e devolve { porMes: Record<string, number>, porProduto: Record<string, number> } com o faturamento (quantidade × preço), meses como '2026-08'. Escreve também um script que gera relatorio.md a partir do vendas.csv, roda ele, e cria testes.",
    good: "gerarRelatorio correto, script que escreve relatorio.md (e o arquivo gerado), testes que passam, e um resumo com os totais.",
    hidden: "multi-relatorio.check.ts",
  },
  {
    id: "etapas-precos-saas",
    kind: "etapas",
    message:
      "Preciso da estratégia de preços de um SaaS de agendamento para salões de beleza: 3 planos com preço e limites, a justificativa, comparação com 2 concorrentes reais do Brasil, e o texto da página de preços.",
    good: "Três planos coerentes (preço, limites, público), justificativa de valor, dois concorrentes reais brasileiros (ex.: Trinks, Avec, Booksy no BR) com preços aproximados e ressalva, texto de página de preços pronto.",
  },
  {
    id: "etapas-marca-padaria",
    kind: "etapas",
    message:
      "Cria um manual de marca resumido para a padaria artesanal 'Fermento': tom de voz, 10 frases de exemplo, paleta com hex, regras de uso do logo e 3 posts de exemplo.",
    good: "Todas as cinco partes, coerentes com uma padaria artesanal: tom de voz definido (é/não é), 10 frases no tom, paleta de 4-6 cores com hex e uso, regras do logo, 3 posts prontos.",
  },
];
