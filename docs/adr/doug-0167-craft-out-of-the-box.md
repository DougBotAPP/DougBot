# doug-0167: Craft out of the box, and the house's rules stay home

Status: accepted (2026-12-10). This instance's own; extends docs/adr/doug-0162-default-agent-knowledge.md and
docs/adr/doug-0013-one-agent-in-several-workspaces.md.

## Context

The criticism that DougBot's agents are "like any other": what comes built in lacks the skills and experience of the
trade, and a person has to put their own into every agent before it works. Measured, it held. The craft eval
(`packages/engine/eval/craft.ts`) gives a plain agent of a new workspace (a name, a role and one line of instructions)
ordinary requests of six business types and has a blind judge check each against what a seasoned professional of that
trade would do. On `main`, Haiku met 41 of 106 lines (pro grade 4.2 of 10) and Sonnet 66 of 106 (5.8). The misses were
of the trade, not the model: a dental clinic's promotion written with its price (the dental council forbids it), a
property ad with no CRECI and a feature nobody gave, a return whose shipping back was left to the customer though the
consumer code puts it on the store, a public complaint answered with a promise to "check" and no fix or deadline.

The house material (the Doug team, doug-0063) is deep in video, design and paid traffic and thin elsewhere: a clinic,
a real-estate agency or a store got generic agents. And what a person teaches an agent, the house's way, has to stay
where it was taught: a person running several workspaces (one per client) has agents joined across them (doug-0013),
and a rule said in one client's workspace must not reach another client's.

## Decision

1. **Trade guides as built-in knowledge.** Six entries in `packages/engine/src/default-knowledge/trades.ts`
   (`TRADE_KNOWLEDGE`): `oficio-saude`, `oficio-imobiliaria`, `oficio-loja`, `oficio-servicos`, `oficio-atendimento`,
   `oficio-infoproduto`, covering the business types the onboarding offers (doug-0051). Each holds the trade's rules
   (councils, the consumer code, the tenancy law, the service-desk decree, LGPD for health data) and its common
   practice, written from public sources and never from any workspace's data, and ends with how the product delivers:
   the finished piece first, a rule the request runs into said and the version that keeps it delivered, a choice only
   the person makes asked after the delivery, approvals, secrets and sign-ins the product's way, and a correction kept
   in the task's skill in the person's words.
2. **The trade stands.** An entry marked `standing` is also matched on the workspace's context and the agent's role
   (`matchingDefaultKnowledge(text, standing)`, wired in `buildRunContext`), so a clinic's agents see their guide in
   every run, a plain hello included, without anyone picking it. Other entries keep matching on the conversation only.
   A CLI session reads its standing words from its system text (`standingWordsOf`) and carries a trade's folder only
   where they name it.
3. **The house's rules stay home.** A skill holding a person's own rules for a task (`holdsPersonRules`,
   docs/adr/doug-0133-task-rules-in-skills.md) crosses to an agent's copies only when it names nothing of its
   workspace: a client, company, project or brand (`namesAnEntity`) or a name another copy's workspace doesn't know
   (`namesFence`, the separate operation's test by names, applied whether or not the workspace is one). The rest is
   craft and travels, as the owner asked of doug-0013. Copies made before keep what they have.

## Consequences

- Measured with the guides (two runs of each case, blind Sonnet judge): Haiku 92 of 106 lines against 41 (pro 7.0
  against 4.2), Sonnet 83 against 66 (6.9 against 5.8). On four tasks written after the guides (held out), Haiku 23 of
  32 against 19 (6.5 against 5.4), Sonnet 25 against 24. Haiku loaded the guide in 18 of 20 runs, Sonnet in 9: where
  Sonnet answers from what it already knows, the guide doesn't reach it, which is the next thing to work on. The eval is
  manual and never in CI; a new trade or a changed guide is measured with `--without-trades` as the other arm.
- A workspace whose context names a trade lists its guide in every run: one line in "# Available skills", stable for
  that workspace, so its cache holds.
- A guide changes with a deploy; a workspace that wants it different installs its own skill under the same slug.
- A person's rule that names a client stays in that client's workspace even when the person wanted it everywhere;
  said again there, or without the client's name, it travels.
