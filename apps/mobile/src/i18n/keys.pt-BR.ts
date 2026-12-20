import type { LocaleStrings } from "@dougbot/i18n/plurals";

/**
 * The app's own strings (pt-BR; English, `keys.en.ts`, is the source), under `mobile.*`.
 * They live here until they move into `@dougbot/i18n` (packages/i18n); `./index.ts` merges them
 * into the shared resources at runtime. `keys.en.ts` must have exactly the same shape (typed below).
 */
export const mobilePtBR = {
  compactChats: "Chats",
  common: {
    back: "Voltar",
    cancel: "Cancelar",
    close: "Fechar",
    continue: "Continuar",
    done: "Pronto",
    retry: "Tentar de novo",
    /** Opens this app's page in the phone's Settings, where a permission it was refused is given. */
    openSettings: "Abrir Ajustes",
    loading: "Carregando",
    or: "ou",
  },
  fold: {
    failed: "Não foi possível atualizar",
    loading: "Consultando…",
    empty: "Nada esperando você",
    one: "1 pendência",
    many: "{{total}} pendências",
    resume: "Abra o aparelho para continuar.",
    refresh: "Atualizar",
    layout: "Modo mesa",
    auto: "Automático",
    table: "Ativar manualmente",
    single: "Desativar",
    openDoug: "Abrir Doug em modo mesa",
    space: "Falta espaço para o modo mesa. Abra a conversa em tela cheia na vertical.",
    pending: "Pendências",
    missions: "Missões",
    pendingHint: "Abra o aparelho para ver as pendências.",
    missionsHint: "Abra o aparelho para ver as missões.",
    missionCount: "Missões aguardando você",
    reply: "Responder",
    chats: "Conversas",
  },
  auth: {
    demo: {
      welcome: "Como quer começar?",
      try: "Conhecer o Doug sem entrar",
      example: "Demonstração com dados fictícios",
      intro: "Oi, eu sou o Doug!",
      prompt: "O que você quer que eu faça com esta anotação?",
      meeting: "Reunião com a Lia",
      note: "A Bia envia o orçamento da vitrine hoje. Se a Lia aprovar até sexta, o Caio faz a instalação na segunda.",
      askTasks: "Organizar as tarefas",
      askDraft: "Escrever para a Lia",
      tasks: "Quem faz o quê",
      quote: "Bia envia o orçamento hoje.",
      approve: "Lia aprova o orçamento até sexta.",
      install: "Com a aprovação, Caio instala a vitrine na segunda.",
      draft: "Rascunho para a Lia",
      message:
        "Oi, Lia! A Bia vai te mandar o orçamento da vitrine hoje. Você consegue dar um retorno até sexta? Com o seu ok, o Caio faz a instalação na segunda.",
      start: "Como começar a usar o Doug",
      computer: "Comece no computador",
      download: "Abra este endereço no computador para instalar o DougBot grátis.",
      copy: "Copiar link de instalação",
      copyFailed: "Não deu para copiar. Toque e segure o endereço para copiar.",
    },
    skyLabel: "Céu com agentes",
    social: {
      failed: "Não deu para entrar agora. Tente de novo.",
      /** The browser's sign-in closed without a session (cancelled, or refused there). */
      unfinished: "O login não terminou. Tente de novo ou use seu email.",
    },
    errors: {
      network: "Sem conexão. Confira a internet e tente de novo.",
      generic: "Algo deu errado. Tente de novo.",
      /** No passo do e-mail, sem conexão: a busca tenta de novo sozinha, o e-mail fica. */
      offlineRetry: "Sem internet agora. Eu continuo assim que voltar.",
    },
    flow: {
      /** The first question, alone: the keyboard is open under it from the start. */
      email: "Qual é o seu e-mail?",
      emailLead: "Para entrar ou criar sua conta.",
      /** Novo por aqui: o nome e a senha numa tela. */
      signUp: "Prazer. Como o time te chama?",
    },
    server: {
      line: "Servidor: {{host}} ·",
      change: "Trocar",
      /** The question is the title; the keyboard's return key ("ir") is the action. */
      title: "Onde fica o seu DougBot?",
      subtitle: "Digite só o nome antes de .mydoug.app ou o endereço completo do servidor.",
      label: "Endereço do servidor",
      placeholder: "equipe.mydoug.app",
      use: "Usar este servidor",
      checking: "Conferindo…",
      scan: "Escanear QR code",
      backTo: "Voltar para {{host}}",
      /** A linha quieta do login termina em "Mudar", que oferece o servidor ou o idioma na lista do sistema. */
      footChange: "Mudar",
      footChoose: "Servidor e idioma",
      footServer: "Outro servidor",
      footLanguage: "Idioma",
      /** A linha quieta do login: onde ele vai (o Cloud ou um servidor), e o jeito de trocar. */
      footCloud: "Entrando no DougBot Cloud",
      footOn: "Entrando em {{host}}",
      footSwitch: "Trocar",
      now: "Agora em {{host}}",
      invalid: "Confira o endereço, algo como equipe.mydoug.app.",
      unreachable: "Não conseguimos falar com {{host}}. Confira o endereço e a internet, e tente de novo.",
      unreachableTailscale:
        "Não conseguimos falar com {{host}}. Ele está no Tailscale: abra o app do Tailscale, conecte e tente de novo. Já está conectado? O computador do servidor pode estar dormindo ou com o app fechado.",
      certificate: "O certificado de {{host}} não é válido. Fale com quem cuida do servidor.",
      notDougBot: "{{host}} não é um servidor DougBot. Confira o endereço.",
      needsHttps:
        "{{host}} não tem HTTPS, e o app do celular precisa dele. Rode o instalador no servidor de novo e escolha Tailscale ou um domínio.",
      serverTooOld: "{{host}} precisa de uma atualização para funcionar com este app.",
      appTooOld: "Atualize o app DougBot para usar {{host}}.",
      down: {
        line: "{{host}} não respondeu.",
        text: "Ele pode estar fora do ar ou fora da sua rede. O app abre sozinho quando ele voltar.",
        tryNow: "Tentar agora",
        /** Ao lado de Sair no splash de espera: corrigir o endereço sem sair da conta. */
        switchServer: "Trocar de servidor",
        /** Beside the wick burning down to the next automatic try. */
        retryIn_one: "tenta de novo em {{count}} s",
        retryIn_other: "tenta de novo em {{count}} s",
      },
    },
    connect: {
      title: "Conectar a este servidor?",
      titleSignIn: "Entrar com a conta do computador?",
      on: "Servidor: {{host}}",
      // Only for a code of a server someone is signed in to: it replaces that one account, never another server's.
      leave: "O código entra neste servidor de novo: se for de outra conta, ela fica no lugar da que está aqui.",
      confirm: "Conectar",
      notNow: "Agora não",
      checking: "Conferindo o servidor…",
      notALink: "Este link não é de um servidor DougBot.",
      tokenFailed: "O código expirou ou já foi usado. Entre com seu e-mail, ou mostre um código novo no computador.",
      tokenFailedStill:
        "O código expirou ou já foi usado. Você continua conectado. Mostre um código novo no computador.",
      signInSlow:
        "Entrar está demorando mais que o normal. Entre com seu e-mail, ou mostre um código novo no computador.",
    },
    scan: {
      hint: "Aponte para o QR code do computador",
      /** Embaixo da câmera: o endereço, para quem não tem código para escanear. */
      typeAddress: "Digitar o endereço",
      notOurs: "Esse QR code não é de um servidor DougBot.",
      cameraTitle: "Usar a câmera",
      cameraText: "Ela só serve para ler o QR code.",
      allow: "Permitir câmera",
      settings: "Abrir Ajustes",
    },
    /** A primeira tela de Entrar: o QR code do computador traz o servidor certo e a conta. */
    qr: {
      title: "Já usa o DougBot no computador?",
      scan: "Escanear QR code",
      /** `settings` e `pair`: os nomes que o site mostra (Configurações, Parear celular). */
      where: "No computador: sua foto › {{settings}} › {{pair}}",
      email: "Entrar com e-mail",
    },
    /** The first question on a new phone, before the QR code and the e-mail (asked once). */
    where: {
      title: "Oi. Onde fica o seu DougBot?",
      lead: "Dá para trocar depois.",
      own: "Meu servidor",
      ownText: "O da sua empresa, ou um que você instalou.",
      tagline: "Onde pessoas e agentes de IA trabalham juntos.",
      /** Uma das duas portas, tão grande quanto a outra: o DougBot Cloud só aceita quem foi convidado. */
      ownContinue: "Continuar em {{host}}",
      ownOther: "Outro servidor",
      cloud: "DougBot Cloud",
      cloudText: "Só para quem foi convidado.",
      cloudSignIn: "Entrar no DougBot Cloud",
      neither: "Não tem nenhum?",
      /** Under the Cloud's button on the first question: who it is for. */
      cloudFor: "Para convidados e empresas implantadas pelo time DougBot.",
      cloudOnly:
        "Se a sua empresa não passou por uma implantação do time DougBot, nem você foi convidado, seu e-mail não vai funcionar aqui.",
      findQr: "Onde está o código QR?",
    },
  },
  org: {
    noneTitle: "Você ainda não está em um workspace",
    noneSubtitle: "Peça um convite a alguém do seu time, ou rode o DougBot num servidor seu.",
    openSite: "Abrir o site",
    signOut: "Sair",
  },
  account: {
    deleteFailed: "Não deu para apagar sua conta agora. Tente de novo.",
    deleted: "Sua conta some de vez em {{date}}. Entre antes disso para restaurar.",
    signedOut: "Você saiu.",
  },
  theme: {
    system: "Sistema",
    light: "Claro",
    dark: "Escuro",
  },
  push: {
    channel: "Avisos",
    channelDescription: "O que espera você, menções e conversas.",
    /** One event line in the conversation, after an agent said it will take a while. */
    offer: {
      line: "Quer saber quando {{name}} terminar?",
      action: "Avisar",
    },
    ask: {
      title: "Saiba quando um agente precisar de você",
      text: "Eles trabalham enquanto você faz outra coisa. Avisamos quando pedem seu ok, terminam o que você pediu ou chamam você.",
      on: "Ativar avisos",
      later: "Agora não",
      done: "Avisos ativados",
      failed: "Não deu para ativar os avisos neste celular.",
      someone: "Um agente",
      examples: "Exemplos de avisos",
      now: "agora",
      minutes: "{{n}} min",
      approval: { title: "{{name}} pede seu ok", body: "Posso seguir com o que você pediu?" },
      finished: { title: "{{name}} terminou", body: "Está pronto o que você pediu." },
      mention: { title: "{{name}} chamou você", body: "Dá uma olhada quando puder?" },
    },
  },
  a11y: {
    agent: "{{name}}, agente",
    agentWorking: "{{name}}, agente, trabalhando",
    agentPlain: "Agente",
    person: "{{name}}",
    loading: "Carregando",
    grabber: "Arraste para baixo para fechar",
    closeSheet: "Fechar",
    send: "Enviar",
    attach: "Anexar e mais",
    hold: "Segure para confirmar",
    clearSearch: "Limpar busca",
  },
  composer: {
    placeholder: "Escreva uma mensagem",
    join: "Juntar ao que está fazendo",
    now: "Parar e mandar",
    choice: "Como mandar enquanto o agente trabalha",
    holdToStop: "Segure para parar e mandar",
  },
  search: {
    placeholder: "Buscar",
  },
  picker: {
    /** A picker's search found none of its options. */
    none: "Nada com “{{text}}”.",
  },
  appLock: {
    title: "Bloqueio do app",
    biometric: {
      faceId: "Face ID",
      touchId: "Touch ID",
      face: "Reconhecimento facial",
      fingerprint: "Impressão digital",
      biometrics: "Biometria",
      devicePasscode: "Senha do aparelho",
    },
    timeout: {
      immediate: "Imediatamente",
      "1m": "Após 1 minuto",
      "5m": "Após 5 minutos",
      "15m": "Após 15 minutos",
      "1h": "Após 1 hora",
    },
    prompt: {
      unlock: "Desbloquear o DougBot com {{method}}",
      enable: "Confirme com {{method}} para ativar o bloqueio",
      disable: "Confirme sua identidade para desativar o bloqueio",
    },
    lock: {
      title: "DougBot bloqueado",
      enterPin: "Digite seu PIN de 6 dígitos para continuar.",
      useBiometric: "Desbloqueie com {{method}} para continuar.",
      unlockWith: "Desbloquear com {{method}}",
      biometricFailed: "Não foi possível autenticar. Tente de novo.",
      biometricLockout: "Muitas tentativas biométricas. Use seu PIN ou a senha do aparelho.",
      biometricUnavailable: "A biometria não está disponível neste aparelho agora.",
      forgotAction: "Esqueceu o PIN? Sair",
      signOutTitle: "Sair para redefinir o bloqueio?",
      signOutText: "Isso encerra todas as contas neste celular e desativa o bloqueio do app.",
    },
    pin: {
      enteredCount: "{{entered}} de {{total}} dígitos informados",
      backspace: "Apagar dígito",
      wrong: "PIN incorreto. Tente de novo.",
      mismatch: "Os PINs não conferem. Tente de novo.",
      lockedOut: "Muitas tentativas incorretas. Tente novamente em {{seconds}} s.",
      createTitle: "Crie um PIN de 6 dígitos",
      createSub: "Salvo com segurança apenas neste celular.",
      enterCurrent: "Digite seu PIN atual",
      enterCurrentSub: "Confirme seu PIN para continuar.",
      enterNew: "Digite o novo PIN de 6 dígitos",
      confirmNew: "Confirme seu PIN",
      confirmNewSub: "Digite os mesmos 6 dígitos de novo.",
      switchSub: "Defina um PIN antes de desativar a biometria.",
    },
    settings: {
      enable: "Bloquear o DougBot",
      enableHint: "Protege o app localmente neste celular. Funciona em servidores na nuvem e próprios.",
      methodSection: "Forma de desbloqueio",
      setPin: "Definir PIN do app",
      changePin: "Alterar PIN do app",
      removePin: "Remover PIN do app",
      methodHintWithPin: "Seu PIN de 6 dígitos é protegido por hash e guardado apenas no cofre deste celular.",
      methodHintDeviceFallback: "Usa a senha do aparelho se a biometria falhar.",
      autoLockSection: "Bloqueio automático",
      autoLock: "Bloquear automaticamente",
      autoLockHint: "Tempo após sair do app até ele bloquear de novo.",
      privacySection: "Privacidade",
      privacyScreen: "Ocultar conteúdo nos apps recentes",
      privacyScreenHint: "Desfoca ou oculta o DougBot no alternador de apps e bloqueia capturas de tela no Android.",
      lockNow: "Bloquear app agora",
    },
    toast: {
      enabled: "Bloqueio do app ativado",
      disabled: "Bloqueio do app desativado",
      pinSaved: "PIN do app salvo",
      pinRemoved: "PIN do app removido",
    },
  },
} satisfies LocaleStrings;
