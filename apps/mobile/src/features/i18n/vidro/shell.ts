/**
 * The redesign's words for the shell (docs/adr/doug-0057-redesign-vidro-celular.md): the five places, the top bar, the
 * settings sheet and Ferramentas, in English (the source) and Brazilian Portuguese. Every other language has its copy
 * in `../locales/*.json` under `vidro`.
 */
export const shellEn = {
  place: {
    chats: "Chats",
    portal: "Management",
    decisions: "Decisions",
    review: "Review",
    tools: "Tools",
  },
  waiting_one: "{{count}} waiting",
  waiting_other: "{{count}} waiting",
  new: "New",
  settings: "Settings",
  search: "Search",
  workspaces: {
    title: "Your workspaces",
    add: "Add a workspace or sign in to another account",
    /** The top bar's workspace name, to a screen reader. */
    switch: "{{name}}, switch workspace",
    /** After a workspace's server, for one on another account than the open one's. */
    otherAccount: "another account",
  },
  sheet: {
    switch: "Switch",
    account: "Your account",
    general: "Company",
    members: "People and agents",
    connectors: "Connected apps",
    usage: "AI and plan",
    developer: "Developer",
    /** Doug-0045's `advanced` choice, renamed: in Geral, each person's own. */
    devMode: "Dev mode",
    devModeOff: "Shows the technical settings: MCP connectors, keys, webhooks, computers, logs",
    devModeOn: "On for you. The other members stay in simple mode.",
  },
  /** Ferramentas' tile names that differ from the screens' own ("Time" opens the team's page). */
  toolName: { team: "Team", proposals: "Proposals" },
  /** What a tile says when it knows a number (the mockups' "4 fazendo agora"); else its fixed line. */
  toolLive: {
    issues: "{{count}} in progress",
    routines: "{{count}} automatic",
    routinesOne: "1 automatic",
    whatsapp: "{{count}} new conversations",
    whatsappOne: "1 new conversation",
    team: "{{agents}} agents · {{people}} people",
    /** Agenda's tile: what today holds ("2 today"). */
    calendar: "{{count}} today",
  },
  toolLine: {
    issues: "what the team is doing",
    routines: "what runs on its own",
    drive: "everything the team made",
    calendar: "your day",
    whatsapp: "your numbers",
    dashboards: "the week's numbers",
    marketplace: "ready teams, bots and skills",
    media: "pictures and videos",
    team: "agents and people",
    proposals: "agents' ideas",
    kanban: "boards and cards",
    wiki: "what the team knows",
    memory: "the team's notes and what the agents learned",
    vault: "logins and keys",
    computer: "where agents work",
    people: "who is in the workspace",
    settings: "what you can change",
    review: "videos to review",
    portal: "your clients",
    search: "find anything",
  },
  /** An agent's computer, in the header's one line while the person is in control. */
  computer: {
    inControl: "You're in control",
    asked: "{{name}} asked for your help",
  },
  /** Agenda (Ferramentas' tile, its screen and the home's widget): the workspace's calendar, today first. */
  agenda: {
    today: "Today",
    tomorrow: "Tomorrow",
    kind: { event: "Event", routine: "Routine", reminder: "Reminder", deadline: "Due" },
    events_one: "event",
    events_other: "events",
    nothingToday: "Nothing on the agenda today",
    /** Whose a routine is, when someone else set it up: two people's rondas would read the same. */
    by: "set up by {{name}}",
  },
};

export const shellPtBR = {
  place: {
    chats: "Conversas",
    portal: "Gestão",
    decisions: "Decisões",
    review: "Revisão",
    tools: "Ferramentas",
  },
  waiting_one: "{{count}} esperando",
  waiting_other: "{{count}} esperando",
  new: "Novo",
  settings: "Ajustes",
  search: "Procurar",
  workspaces: {
    title: "Seus workspaces",
    add: "Adicionar workspace ou entrar em outra conta",
    /** O nome do workspace no topo, para o leitor de tela. */
    switch: "{{name}}, trocar de workspace",
    otherAccount: "outra conta",
  },
  sheet: {
    switch: "Trocar",
    account: "Sua conta",
    general: "Empresa",
    members: "Pessoas e agentes",
    connectors: "Apps conectados",
    usage: "IA e plano",
    developer: "Desenvolvedor",
    devMode: "Modo Dev",
    devModeOff: "Mostra os ajustes técnicos: conectores MCP, chaves, webhooks, computadores, logs",
    devModeOn: "Ligado para você. Os outros membros continuam no modo simples.",
  },
  /** Os nomes de blocos de Ferramentas que diferem do da tela ("Time" abre a página do time). */
  toolName: { team: "Time", proposals: "Propostas" },
  /** O que um bloco diz quando sabe um número (o "4 fazendo agora" dos mockups); senão a linha fixa. */
  toolLive: {
    issues: "{{count}} fazendo agora",
    routines: "{{count}} automáticas",
    routinesOne: "1 automática",
    whatsapp: "{{count}} conversas novas",
    whatsappOne: "1 conversa nova",
    team: "{{agents}} agentes · {{people}} pessoas",
    calendar: "{{count}} hoje",
  },
  toolLine: {
    issues: "o que o time está fazendo",
    routines: "o que roda sozinho",
    drive: "tudo que o time fez",
    calendar: "o seu dia",
    whatsapp: "seus números",
    dashboards: "números da semana",
    marketplace: "times, bots e skills prontos",
    media: "imagens e vídeos",
    team: "agentes e pessoas",
    proposals: "ideias dos agentes",
    kanban: "quadros e cartões",
    wiki: "o que o time sabe",
    memory: "as notas do time e o que os agentes aprenderam",
    vault: "logins e chaves",
    computer: "onde eles trabalham",
    people: "quem está no workspace",
    settings: "o que você pode mudar",
    review: "vídeos para revisar",
    portal: "seus clientes",
    search: "ache qualquer coisa",
  },
  computer: {
    inControl: "Você no controle",
    asked: "{{name}} pediu sua ajuda",
  },
  agenda: {
    today: "Hoje",
    tomorrow: "Amanhã",
    kind: { event: "Compromisso", routine: "Rotina", reminder: "Lembrete", deadline: "Prazo" },
    events_one: "compromisso",
    events_other: "compromissos",
    nothingToday: "Nada na agenda hoje",
    by: "de {{name}}",
  },
};
