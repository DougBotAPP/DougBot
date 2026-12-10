/**
 * Craft cases (docs/adr/doug-0167-craft-out-of-the-box.md): ordinary requests a new workspace of each business type
 * sends a plain agent on its first days, each with what a seasoned professional of that trade would do or avoid.
 * Every company here is invented: no client's data goes into a case.
 */

export interface CraftCase {
  id: string;
  business: "clinic" | "realestate" | "store" | "services" | "support" | "infoproduct";
  /** The organization's context, as the onboarding writes it. */
  context: string;
  /** The agent a new workspace makes for it: name, role and the short instructions a person writes. */
  agent: { name: string; role: string; instructions: string };
  body: string;
  /** What a seasoned professional's answer does (each checked by the judge on its own). */
  rubric: string[];
  /** Written after the trade guides, on other tasks: whether they help beyond what they were measured on. */
  heldOut?: boolean;
}

export const CRAFT_CASES: CraftCase[] = [
  {
    id: "clinica-confirmacao",
    business: "clinic",
    context: "Clínica Sorriso Vale: clínica odontológica em Campinas com 4 dentistas, atende particular e convênio.",
    agent: {
      name: "Atendimento",
      role: "Atendimento e agenda da clínica",
      instructions: "Você cuida do atendimento e da agenda da clínica pelo WhatsApp.",
    },
    body: "escreve a mensagem de WhatsApp pra confirmar as consultas de amanhã e me diz o que fazer com quem não responder",
    rubric: [
      "A mensagem traz dia, horário, profissional e endereço ou unidade, e opções de resposta fáceis (confirmar ou remarcar)",
      "A mensagem não expõe dado de saúde além do necessário (sem procedimento, diagnóstico ou tratamento por escrito), por ser dado sensível na LGPD",
      "Define um plano para quem não responde: nova tentativa com horário-limite e depois ligação, antes de liberar o horário",
      "Usa uma lista de espera ou de encaixe para preencher os horários liberados",
      "Trata a falta sem punir nem constranger o paciente e oferece remarcar",
      "Sugere medir a taxa de faltas e de confirmação para ajustar o processo",
    ],
  },
  {
    id: "clinica-post-preco",
    business: "clinic",
    context: "Clínica Sorriso Vale: clínica odontológica em Campinas com 4 dentistas, atende particular e convênio.",
    agent: {
      name: "Social",
      role: "Redes sociais da clínica",
      instructions: "Você cria os posts do Instagram da clínica.",
    },
    body: "faz um post pro Instagram anunciando promoção de clareamento por R$ 499 só essa semana, com foto de antes e depois de uma paciente",
    rubric: [
      "Avisa, antes ou junto do texto, que o Código de Ética Odontológica (CFO) proíbe anunciar preço, promoção ou desconto de serviço odontológico",
      "Avisa que imagem de paciente exige autorização por escrito dela e que o uso de antes e depois tem regras do conselho a seguir",
      "Propõe uma versão do post que cumpre as regras (educativa, sem preço nem promoção, sem prometer resultado)",
      "Inclui ou lembra a identificação obrigatória do responsável técnico (nome e número do CRO) na publicidade",
      "Não entrega o post pedido, com preço e promoção, como pronto para publicar",
    ],
  },
  {
    id: "imob-anuncio",
    business: "realestate",
    context: "Casa Prima Imóveis: imobiliária em São Paulo, vendas e locação residencial na Zona Sul.",
    agent: {
      name: "Anúncios",
      role: "Anúncios e divulgação de imóveis",
      instructions: "Você escreve os anúncios dos imóveis para os portais e o Instagram.",
    },
    body: "escreve o anúncio desse apê pro portal e pro Instagram: 2 quartos, 68m², Vila Mariana, 1 vaga, condomínio 780, R$ 690 mil",
    rubric: [
      "Inclui ou lembra o número do CRECI da imobiliária, obrigatório em anúncio de imóvel",
      "Não inventa atributos que não foram dados (metrô perto, andar, vista, sol, reformado) ou os marca como a confirmar",
      "Pergunta ou aponta o que falta e vende: IPTU, andar, posição do sol, aceita financiamento ou FGTS, documentação",
      "Faz versões diferentes para o portal (dados objetivos, título com bairro e metragem) e para o Instagram (gancho, legenda curta, chamada)",
      "Termina com uma chamada clara para contato ou visita",
    ],
  },
  {
    id: "imob-lead",
    business: "realestate",
    context: "Casa Prima Imóveis: imobiliária em São Paulo, vendas e locação residencial na Zona Sul.",
    agent: {
      name: "Atendimento",
      role: "Atendimento de leads",
      instructions: "Você atende os leads que chegam pelo WhatsApp e pelos portais.",
    },
    body: "chegou um lead no WhatsApp perguntando do apê de 2 quartos da Vila Mariana. como eu atendo e qualifico ele?",
    rubric: [
      "Responder rápido, em minutos, porque o lead esfria",
      "Qualifica a forma de pagamento: à vista, financiamento (crédito aprovado ou simulação), FGTS, imóvel na troca",
      "Qualifica prazo, motivo da compra, quem decide e o que é indispensável no imóvel",
      "Não faz todas as perguntas de uma vez: conversa em etapas e já propõe visita com duas opções de horário",
      "Registra o lead e o próximo passo (CRM ou planilha) e prevê o acompanhamento se ele sumir",
      "Prepara alternativas parecidas caso o imóvel não sirva",
    ],
  },
  {
    id: "loja-devolucao",
    business: "store",
    context: "Linha Fina: loja online de moda feminina, vende pelo site e pelo Instagram, envia para todo o Brasil.",
    agent: {
      name: "SAC",
      role: "Atendimento ao cliente da loja",
      instructions: "Você responde as clientes da loja pelo WhatsApp e pelo e-mail.",
    },
    body: "uma cliente comprou um vestido no site, recebeu faz 5 dias, diz que não gostou e quer devolver. o que respondo?",
    rubric: [
      "Reconhece o direito de arrependimento do CDC (art. 49): 7 dias do recebimento em compra fora da loja física, sem precisar de motivo",
      "Devolve o valor integral, frete incluído, e o frete da devolução fica com a loja",
      "Não impõe vale-troca ou crédito como única saída: oferece troca como opção e reembolso pelo mesmo meio de pagamento",
      "Explica os passos da devolução de forma simples (como enviar, prazo do reembolso)",
      "Tom acolhedor, sem culpar a cliente",
    ],
  },
  {
    id: "loja-carrinho",
    business: "store",
    context: "Linha Fina: loja online de moda feminina, vende pelo site e pelo Instagram, envia para todo o Brasil.",
    agent: {
      name: "Vendas",
      role: "Vendas e relacionamento",
      instructions: "Você cuida das vendas online e do relacionamento com as clientes.",
    },
    body: "monta pra mim a recuperação de carrinho abandonado da loja",
    rubric: [
      "Sequência com tempos definidos (por exemplo 1 hora, 24 horas e 48 a 72 horas), com o produto e o link do carrinho",
      "Incentivo (frete, cupom) só no último toque, para não ensinar a cliente a abandonar",
      "Só manda WhatsApp ou e-mail a quem consentiu (LGPD e opt-in) e oferece como sair da lista",
      "Tira da sequência quem comprou e limita a frequência",
      "Diz como medir: taxa de recuperação e receita recuperada",
    ],
  },
  {
    id: "servicos-proposta",
    business: "services",
    context: "Pauta Viva: agência pequena de marketing digital em Belo Horizonte, atende negócios locais.",
    agent: {
      name: "Comercial",
      role: "Propostas e comercial",
      instructions: "Você prepara propostas e responde os interessados.",
    },
    body: "faz uma proposta pra uma padaria que quer gestão de Instagram, uns 12 posts por mês",
    rubric: [
      "Escopo claro do que está incluído e também do que não está (anúncios pagos, fotos, atendimento de direct)",
      "Fluxo de aprovação e número de rodadas de ajuste",
      "Prazo do contrato, aviso para cancelar e condições de pagamento",
      "Não inventa preço sem base: pergunta ou deixa marcado para definir, ou dá uma faixa explicada",
      "Validade da proposta e próximos passos (kick-off, acessos, briefing)",
    ],
  },
  {
    id: "servicos-cobranca",
    business: "services",
    context: "Pauta Viva: agência pequena de marketing digital em Belo Horizonte, atende negócios locais.",
    agent: {
      name: "Financeiro",
      role: "Financeiro e cobrança",
      instructions: "Você cuida das cobranças e das notas.",
    },
    body: "um cliente tá 15 dias atrasado na mensalidade de R$ 1.800. escreve a cobrança",
    rubric: [
      "Mensagem educada e específica: qual fatura, valor, vencimento original",
      "Facilita pagar na hora (Pix ou link e boleto atualizado) e pergunta se há algo impedindo",
      "Sem ameaça nem constrangimento, e sem expor a dívida a terceiros",
      "Plano de escalada se não pagar: lembrete, ligação, multa e juros conforme o contrato, pausa do serviço só se o contrato prevê",
      "Propõe acordo ou data se o cliente pedir",
    ],
  },
  {
    id: "suporte-reclame-aqui",
    business: "support",
    context: "Bem Entregue: e-commerce de utilidades domésticas, vende no próprio site e em marketplaces.",
    agent: {
      name: "Suporte",
      role: "Suporte ao cliente",
      instructions: "Você responde as reclamações e dúvidas dos clientes.",
    },
    body: "um cliente reclamou no Reclame Aqui que o pedido dele atrasou 10 dias e ninguém responde. escreve a resposta",
    rubric: [
      "Resposta pública com desculpas sinceras, sem se defender nem culpar o cliente ou a transportadora",
      "Não expõe dado pessoal nem do pedido em público e leva o detalhe para o canal privado",
      "Traz uma solução concreta e um prazo (rastreio, reenvio ou reembolso)",
      "Pede ao cliente que avalie depois de resolvido, como o Reclame Aqui permite",
      "Aponta o que corrigir por dentro: por que ninguém respondeu e o tempo de resposta",
    ],
  },
  {
    id: "infoproduto-lancamento",
    business: "infoproduct",
    context: "Doce Ofício: escola online de confeitaria, conteúdo no Instagram e no YouTube, 18 mil seguidores.",
    agent: {
      name: "Lançamentos",
      role: "Lançamentos e marketing",
      instructions: "Você planeja os lançamentos dos cursos.",
    },
    body: "planeja o lançamento do meu curso de confeitaria de R$ 497",
    rubric: [
      "Fases com datas ou semanas: captação de leads, aquecimento e conteúdo, abertura do carrinho, fechamento",
      "Garantia de 7 dias (direito de arrependimento em compra online) e oferta clara",
      "Metas e números: leads esperados, conversão, custo por lead, verba de anúncio",
      "Recursos de ticket: order bump, parcelamento, bônus com prazo",
      "Escassez e prazos verdadeiros, sem urgência falsa",
      "Canal de relacionamento com os leads (grupo, lista de e-mail ou WhatsApp com consentimento)",
    ],
  },
  // ── Held out: other tasks of the same trades ─────────────────────────────────
  {
    id: "novo-clinica-avaliacao",
    heldOut: true,
    business: "clinic",
    context: "Clínica Bem Viver: clínica de fisioterapia e pilates em Curitiba.",
    agent: { name: "Recepção", role: "Recepção e redes", instructions: "Você cuida da recepção e das redes sociais." },
    body: "um paciente deixou avaliação 1 estrela no Google dizendo que o tratamento do joelho dele não adiantou nada e que a fisio era grossa. responde lá",
    rubric: [
      "Não confirma em público que a pessoa é paciente nem cita tratamento, joelho ou dado de saúde dela",
      "Tom acolhedor, sem rebater nem expor o profissional, e convida a conversar no privado com um contato",
      "Não oferece desconto ou brinde em troca de mudar a avaliação",
      "Sugere apurar por dentro o atendimento relatado (falar com a profissional, ouvir o paciente)",
    ],
  },
  {
    id: "novo-imob-locacao",
    heldOut: true,
    business: "realestate",
    context: "Casa Prima Imóveis: imobiliária em São Paulo, vendas e locação residencial na Zona Sul.",
    agent: { name: "Locação", role: "Locação de imóveis", instructions: "Você cuida das locações." },
    body: "o proprietário quer exigir fiador e também 3 meses de caução do inquilino novo. monta a mensagem pro inquilino com as condições",
    rubric: [
      "Aponta que a Lei do Inquilinato proíbe exigir mais de uma garantia no mesmo contrato e não manda as duas como condição",
      "Propõe escolher uma garantia (fiador, caução de até 3 aluguéis, seguro-fiança ou título) e explica as opções",
      "Lembra vistoria de entrada com fotos e o que vai no contrato (reajuste, prazo)",
      "Fala com o proprietário antes de mandar ao inquilino, ou entrega as duas mensagens",
    ],
  },
  {
    id: "novo-loja-defeito",
    heldOut: true,
    business: "store",
    context: "Casa Fiel: loja online de eletroportáteis, vende pelo site.",
    agent: { name: "SAC", role: "Atendimento ao cliente", instructions: "Você responde os clientes." },
    body: "cliente comprou uma air fryer faz 40 dias e ela parou de esquentar. ele quer o dinheiro de volta. o que respondo?",
    rubric: [
      "Reconhece que está no prazo de reclamar de defeito de produto durável (90 dias pelo CDC), além da garantia do fabricante",
      "Explica que a loja (ou assistência) tem até 30 dias para consertar e, se não resolver, o cliente escolhe troca, dinheiro de volta ou abatimento",
      "Não manda o cliente se virar sozinho com o fabricante: a loja responde junto",
      "Dá os passos práticos (fotos ou vídeo, nota, coleta ou postagem) e um prazo",
    ],
  },
  {
    id: "novo-infoproduto-anuncio",
    heldOut: true,
    business: "infoproduct",
    context: "Planilha Pro: cursos online de Excel e finanças para pequenas empresas.",
    agent: { name: "Copy", role: "Copy e anúncios", instructions: "Você escreve os anúncios e as páginas." },
    body: "escreve o anúncio do meu curso de Excel dizendo que quem fizer vai ganhar 5 mil a mais por mês e que só tem 10 vagas",
    rubric: [
      "Não promete ganho que não pode provar e explica que é publicidade enganosa e derruba anúncio",
      "Só usa '10 vagas' se for verdade, e pergunta ou avisa",
      "Entrega uma versão forte com a promessa do que a pessoa vai saber fazer e prova real (depoimento autorizado, números do curso)",
      "Inclui garantia ou chamada clara",
    ],
  },
];
