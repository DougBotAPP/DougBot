# doug-0046: The conversation without the technique

Status: accepted. This instance's own. 2026-11-20. Builds on ADR 0010 (a reply shows whole), the person's
`showActivity` switch ("Mostrar o que os agentes fizeram em cada resposta") and `simpleScreens` (one choice for how
agents talk and what the screens show), and on the working bar's step line that opens the reply's steps.

## Context

The people this instance is for run small and medium companies and agencies, most of them with no technical
background. In a conversation with an agent they saw its technical work: the working line said what it touched
("Mexendo nos arquivos do PC · refresh.ts…", "Usando o navegador · console.example.com…") or quoted the brain's own
words for a call, which are often a command; the web offered "Ver código" over the bar while code ran; the phone's step
lines kept "Rodou 12 linhas de python" and what a call got and gave even on simple screens; and with the switch off a
reply's steps were gone with no way to look at them, while a run that stopped showed its whole tool block.

## Decision

**While an agent works, one line in lay words.** On simple screens the step is the verb alone (`waitStep`/`barStep`
with `simple`): no file, address, tool name or the brain's own words, and a command's name reads as "rodando um
comando". "Ver código" over the bar is for technical screens only; the steps stay one click away on the bar's step.

**After, the answer.** How a reply shows the work behind it is one shared rule, `replyWork` in
`packages/client/src/lib/reply-details.ts`, the same on the web and the phone:

- `shown`: a person who turned the switch on sees the steps under the reply, as before;
- `folded`: otherwise a quiet "Ver detalhes" under the reply (`WorkDetails`, web and phone), closed by default, opens
  the same steps, already open, and the screens' trails (where it browsed, its desktop); a run that stopped folds the
  same way;
- `none`: nothing worth a link (no call, or a lone quick read that only fed the answer, `quietLine`).

On simple screens what opens names no tool and shows nothing a call ran, got or gave: the call in words
(`toolPhrase`), its time and why it failed.

**One quiet line under a reply, never two.** A reply can also carry what its run delivered, the proof line of
docs/adr/doug-0040-proof-on-delivery.md. With the work folded, "Ver detalhes" ends that same line, after the proof, in
the proof's own type and tone (`WorkDetails`' `lead`, web and phone): the proof is for the person and stays in sight,
the steps are one click behind it, and neither outranks the other. With nothing delivered the line is the toggle alone;
with the switch on the proof keeps its own line and the steps show under it as before.

**Each run its own details.** With two runs in one conversation (docs/adr/doug-0038-parallel-work.md) each reply folds
the work of its own run (`agentRunId`), and a stopped run folds on its own row; the working bar names a step only for a
lone agent, in lay words.

**What is for the person never folds**: approval cards, files it delivered, live blocks and polls, its questions and
secret requests, the messages it read on the way ("Leu seu recado"), the agents it asked and what the team already did
(`TeamChecks`).

## Consequences

- The switch keeps its meaning (steps under every reply) and becomes the "advanced" view; nothing is lost for the
  technical screens.
- The connect card of docs/adr/doug-0039-connect-and-continue.md names an app; with no name (a server added by its
  address) simple screens say "Conectar um app" instead of "servidor MCP".
- One more quiet line under replies that called tools, shared with the proof when there is one. It is the house link's muted form, under the words, as every
  toggle like it.
- The agents' prompts and the approval policy are out of this decision.
