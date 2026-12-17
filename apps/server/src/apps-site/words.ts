import type { AppShellWords } from "@dougbot/client/lib/local-app-shell";

/**
 * What a published app's own pages say around the app (docs/adr/doug-0191-published-apps.md). Sent with the page, for
 * people who may have no account here: the workspace's strings are a hundred times this. English where there is no other.
 */
export interface AppSiteWords {
  shell: AppShellWords;
  /** The name of a page whose app isn't said. */
  app: string;
  open: string;
  missing: { title: string; text: string };
  closed: { title: string; text: string };
  denied: { title: string; text: string };
  broken: { title: string; text: string };
  back: string;
}

const en: AppSiteWords = {
  app: "App",
  open: "Open the app",
  missing: { title: "There is no app here", text: "Check the address with whoever sent it to you." },
  closed: { title: "This app isn't available now", text: "Whoever made it can tell you when it's back." },
  denied: {
    title: "You can't open this app",
    text: "Ask someone on the team that made it to give you access, or come in with another account.",
  },
  broken: { title: "This sign-in link is incomplete", text: "Go back to the app and sign in again." },
  back: "Go to DougBot",
  shell: {
    visibility: { private: "Private", workspace: "Team", invited: "By invitation", public: "Public" },
    signIn: "Sign in",
    signOut: "Sign out",
    close: "Close",
    cancel: "Not now",
    loading: "Opening",
    failed: "The app didn't open.",
    retry: "Try again",
    gateTitle: "Sign in to open this app",
    gateTeam: "Only the team that made it can open it.",
    gateGuests: "Use the email you were invited with, or your team account.",
    member: "Continue with DougBot",
    or: "or",
    email: "Your email",
    emailExample: "ana@example.com",
    sendCode: "Send me a code",
    code: "6-digit code",
    codeSent: "If {email} can open this app, a code is on its way.",
    enter: "Open the app",
    anotherCode: "Send another code",
    anotherEmail: "Use another email",
    noEmail: "Invited people come in with the link they were sent.",
    inviteTitle: "You were invited to this app",
    inviteText: "The invitation works once, in this browser.",
    inviteOpen: "Open the app",
    downloadTitle: "Save {file}?",
    download: "Save",
    askDoug: "Ask the Doug",
    askText: "The app wrote this request. Change it as you like, then paste it in DougBot.",
    askMessage: "Your request",
    askOpen: "Copy and open DougBot",
    askCopied: "Copied",
    askCopyFailed: "Select the text and copy it.",
    errors: {
      generic: "It didn't work. Try again.",
      offline: "You seem to be offline.",
      "app.email_invalid": "Type a valid email.",
      "app.email_unavailable": "This app can't send codes now.",
      "app.code_wrong": "That code isn't right.",
      "app.code_expired": "This code expired. Ask for a new one.",
      "app.code_tries": "Too many tries. Ask for a new code.",
      "app.code_wait": "A code was just sent. Wait a minute to ask again.",
      "app.too_many": "Too many tries. Wait a little.",
      "app.invite_invalid": "This invitation was already used or isn't valid anymore.",
      "app.no_access": "You can't open this app.",
      "app.sso_invalid": "The sign-in didn't complete. Try again.",
    },
  },
};

const pt: AppSiteWords = {
  app: "App",
  open: "Abrir o app",
  missing: { title: "Não há nenhum app aqui", text: "Confira o endereço com quem enviou para você." },
  closed: { title: "Este app não está disponível agora", text: "Quem criou o app pode dizer quando ele volta." },
  denied: {
    title: "Você não pode abrir este app",
    text: "Peça acesso a alguém do time que criou o app ou entre com outra conta.",
  },
  broken: { title: "Este link de entrada está incompleto", text: "Volte para o app e entre de novo." },
  back: "Ir para o DougBot",
  shell: {
    visibility: { private: "Privado", workspace: "Time", invited: "Por convite", public: "Público" },
    signIn: "Entrar",
    signOut: "Sair",
    close: "Fechar",
    cancel: "Agora não",
    loading: "Abrindo",
    failed: "O app não abriu.",
    retry: "Tentar de novo",
    gateTitle: "Entre para abrir este app",
    gateTeam: "Só o time que criou o app pode abrir.",
    gateGuests: "Use o e-mail do convite ou a sua conta do time.",
    member: "Continuar com o DougBot",
    or: "ou",
    email: "Seu e-mail",
    emailExample: "ana@exemplo.com",
    sendCode: "Enviar código",
    code: "Código de 6 dígitos",
    codeSent: "Se {email} puder abrir este app, um código está a caminho.",
    enter: "Abrir o app",
    anotherCode: "Enviar outro código",
    anotherEmail: "Usar outro e-mail",
    noEmail: "Quem foi convidado entra pelo link que recebeu.",
    inviteTitle: "Você foi convidado para este app",
    inviteText: "O convite funciona uma vez, neste navegador.",
    inviteOpen: "Abrir o app",
    downloadTitle: "Salvar {file}?",
    download: "Salvar",
    askDoug: "Pedir ao Doug",
    askText: "O app escreveu este pedido. Mude o que quiser e cole no DougBot.",
    askMessage: "Seu pedido",
    askOpen: "Copiar e abrir o DougBot",
    askCopied: "Copiado",
    askCopyFailed: "Selecione o texto e copie.",
    errors: {
      generic: "Não deu certo. Tente de novo.",
      offline: "Você parece estar sem internet.",
      "app.email_invalid": "Digite um e-mail válido.",
      "app.email_unavailable": "Este app não consegue enviar códigos agora.",
      "app.code_wrong": "O código não confere.",
      "app.code_expired": "Este código venceu. Peça outro.",
      "app.code_tries": "Muitas tentativas. Peça um código novo.",
      "app.code_wait": "Um código acabou de ser enviado. Espere um minuto para pedir outro.",
      "app.too_many": "Muitas tentativas. Espere um pouco.",
      "app.invite_invalid": "Este convite já foi usado ou não vale mais.",
      "app.no_access": "Você não pode abrir este app.",
      "app.sso_invalid": "A entrada não foi concluída. Tente de novo.",
    },
  },
};

export const siteWords = (locale: string): AppSiteWords => (locale.toLowerCase().startsWith("pt") ? pt : en);
