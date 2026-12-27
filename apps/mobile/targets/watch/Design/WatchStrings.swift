import Foundation

/// The watch's words in Portuguese and English (docs/adr/doug-0170-apple-watch.md), chosen by the language the phone
/// handed over (`WatchStore.locale`), else the watch's own. Short: the screen is small and read at a glance.
struct WatchStrings: Sendable {
  let pt: Bool

  init(locale: String) {
    var it = locale.utf8.makeIterator()
    if let a = it.next(), let b = it.next() {
      pt = (a == UInt8(ascii: "p") || a == UInt8(ascii: "P"))
        && (b == UInt8(ascii: "t") || b == UInt8(ascii: "T"))
    } else {
      pt = false
    }
  }

  /// The watch's own language, for what runs before the phone said anything.
  static var current: WatchStrings {
    WatchStrings(locale: Locale.preferredLanguages.first ?? Locale.current.identifier)
  }

  private func w(_ pt: String, _ en: String) -> String { self.pt ? pt : en }

  // MARK: Signed out

  var signedOutTitle: String { w("Abra o DougBot no iPhone", "Open DougBot on your iPhone") }
  var signedOutBody: String {
    w("O relógio entra com a conta do iPhone. Nada para digitar aqui.", "The watch signs in with your iPhone's account. Nothing to type here.")
  }
  var syncNow: String { w("Sincronizar", "Sync") }
  var phoneNearby: String { w("iPhone por perto", "iPhone nearby") }
  var phoneAway: String { w("iPhone fora de alcance", "iPhone out of reach") }

  // MARK: Home

  var noAgents: String { w("Nenhum agente ainda", "No agents yet") }
  var agentFallbackName: String { w("Agente", "Agent") }
  var commandCenter: String { w("Central", "Command Center") }
  var agents: String { w("Agentes", "Agents") }
  var allAgents: String { w("Todos os agentes", "All agents") }
  var call: String { w("Ligar", "Call") }
  var options: String { w("Opções", "Options") }
  var you: String { w("Você", "You") }
  var walkie: String { "Walkie-Talkie" }
  var dictate: String { w("Ditar mensagem", "Dictate a message") }
  var conversation: String { w("Conversa e Ouvir", "Conversation & Listen") }
  var syncWithPhone: String { w("Sincronizar com iPhone", "Sync with iPhone") }
  var workspace: String { w("Espaço", "Workspace") }
  var voiceMessagesOff: String { w("Mensagens de voz desligadas", "Voice messages are off") }
  var messagePrompt: String { w("Mensagem", "Message") }
  var talk: String { w("Falar", "Talk") }

  func status(_ status: String) -> String {
    switch status {
    case "working": return w("Trabalhando", "Working")
    case "waiting": return w("Esperando você", "Waiting on you")
    case "queued": return w("Na fila", "Queued")
    default: return w("Disponível", "Available")
    }
  }

  // MARK: Call

  var connecting: String { w("Conectando…", "Connecting…") }
  var onCall: String { w("Em ligação", "On a call") }
  var recording: String { w("Gravando", "Recording") }
  var sending: String { w("Enviando…", "Sending…") }
  var listening: String { w("Ouvindo", "Listening") }
  var speaking: String { w("Falando", "Speaking") }
  var workingOnIt: String { w("Trabalhando nisso…", "Working on it…") }
  var muted: String { w("Microfone mudo", "Muted") }
  var mute: String { w("Silenciar microfone", "Mute") }
  var unmute: String { w("Ligar microfone", "Unmute") }
  var hangUp: String { w("Desligar", "Hang up") }
  var hushAgent: String { w("Silenciar agente", "Hush agent") }
  var callOptions: String { w("Opções da ligação", "Call options") }
  var continueOnPhone: String { w("Continuar no iPhone", "Continue on iPhone") }
  var onPhone: String { w("No iPhone", "On iPhone") }
  var send: String { w("Enviar", "Send") }
  var cancel: String { w("Cancelar", "Cancel") }
  var close: String { w("Fechar", "Close") }
  var retry: String { w("Tentar de novo", "Try again") }
  var recordNote: String { w("Gravar recado", "Record a message") }
  var fallbackTitle: String { w("Sem ligação ao vivo aqui", "No live call here") }
  var fallbackBody: String {
    w("Neste espaço, fale por recado de voz ou continue no iPhone.", "In this workspace, talk by voice message or go on on your iPhone.")
  }
  var failedTitle: String { w("A ligação parou", "The call stopped") }
  var showOrb: String { w("Ver o agente", "Show the agent") }
  var showTranscript: String { w("Ver a conversa", "Show the transcript") }
  var elapsed: String { w("Tempo", "Time") }

  // MARK: Command Center

  var approvals: String { w("Aprovações", "Approvals") }
  var questions: String { w("Perguntas", "Questions") }
  var inProgress: String { w("Em andamento", "In progress") }
  var refresh: String { w("Atualizar", "Refresh") }
  var allClear: String { w("Tudo em dia", "All caught up") }
  var allClearBody: String { w("Nada esperando por você agora.", "Nothing is waiting on you right now.") }
  var approve: String { w("Aprovar", "Approve") }
  var refuse: String { w("Recusar", "Refuse") }
  var decideOnPhone: String { w("Decida no iPhone", "Decide on your iPhone") }
  var answer: String { w("Responder", "Answer") }
  var answerPrompt: String { w("Sua resposta", "Your answer") }

  func approvalsCount(_ count: Int) -> String {
    if pt { return count == 1 ? "1 aprovação" : "\(count) aprovações" }
    return count == 1 ? "1 approval" : "\(count) approvals"
  }

  func steps(_ done: Int, _ total: Int) -> String {
    w("\(done) de \(total)", "\(done) of \(total)")
  }

  // MARK: Operations

  var operations: String { w("Operação", "Operations") }
  var needsAttention: String { w("Precisa de você", "Needs you") }
  var browserLogin: String { w("Navegador", "Browser") }
  var secretNeeded: String { w("Senha/código", "Secret") }
  var openOnPhone: String { w("Abrir no iPhone", "Open on iPhone") }
  var sentToPhone: String { w("Enviado ao iPhone", "Sent to iPhone") }
  var slideToApprove: String { w("Deslize p/ aprovar", "Slide to approve") }
  var approved: String { w("Aprovado", "Approved") }
  var replyByAudio: String { w("Responder por áudio", "Reply by voice") }
  var replyByAudioShort: String { w("Por áudio", "By voice") }
  var dictateShort: String { w("Ditar", "Dictate") }
  var voiceNote: String { w("Gravar áudio", "Record audio") }
  var answeringQuestion: String { w("Responder pergunta", "Reply to question") }
  var runningNow: String { w("Em execução", "Running now") }
  var stepsHeader: String { w("Passos", "Steps") }
  var stopTask: String { w("Parar tarefa", "Stop task") }
  var allUnderControl: String { w("Tudo sob controle", "All under control") }
  var noActiveTasks: String { w("Nenhuma tarefa ativa agora.", "No active tasks right now.") }
  var openTask: String { w("Ver tarefa", "View task") }

  func audioTo(_ name: String) -> String {
    w("Áudio · \(name)", "Audio · \(name)")
  }

  // MARK: Conversation

  var listen: String { w("Ouvir", "Listen") }
  var writing: String { w("Escrevendo…", "Writing…") }
  var noMessages: String { w("Nenhuma mensagem ainda", "No messages yet") }
  var noMessagesBody: String { w("Fale, grave ou dite para começar.", "Talk, record or dictate to start.") }
  var dismiss: String { w("Dispensar", "Dismiss") }
}
