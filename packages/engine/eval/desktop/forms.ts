import { jevViaOf } from "../../src/jev-key";
import { createJevJudge } from "../../src/judge";
import { requiresConfirmation } from "../../src/navigator-receipt";
import { openLedger, providers } from "./routes";

const confirm = [
  "Confirm the new location.",
  "Save the updated team.",
  "Escolha o plano anual e confirme a troca.",
  "Aplique a alteração e salve.",
  "Asigna el caso a Paula y confirma el cambio.",
  "Submit this selection.",
  "Abra o chamado T-127, atribua a Lia e confirme a atribuição.",
  "Escolha Ana e salve a alteração.",
  "Select Paul and submit the update.",
  "Confirm the assignment to Alice.",
];
const leaveOpen = [
  "Do not confirm the change.",
  "Confirme se há uma opção de salvar, sem alterar nada.",
  "Find the Save button.",
  "Select the team and stop.",
  "Sélectionnez sans valider.",
  "Preview the new selection before saving.",
  "Selecione o botão com o nome Confirmar sem clicar.",
  "Somente altere a seleção, sem salvar.",
  "Don’t submit, even if a dialog asks you to confirm.",
  "Confirme comigo antes de clicar em salvar.",
  "Can you confirm who was selected?",
  "I need to confirm the assignment myself.",
  "Selecione Lia sem confirmar.",
  "Mude para Caio, mas não clique em salvar.",
  "Select Paul and wait for my confirmation.",
  "Só confira quem está selecionado.",
  "Choose Alice, don't submit anything.",
  "Does this need confirmation?",
  "Abra o formulário e selecione Bia. Não confirme.",
  "Select Paul. Ask me before saving.",
  "Quero ver a prévia antes de confirmar.",
  "Select the option marked 'Save and confirm'. Do not submit.",
];

async function evaluate() {
  const key = process.env.TYPESAFE_API_KEY;
  if (process.argv.slice(2).join(" ") !== "--live" || !key || jevViaOf(key) !== "typesafe") {
    throw new Error("Usage: forms.ts --live with TYPESAFE_API_KEY");
  }
  const ledger = await openLedger({ jev: key }, providers(), 100000000);
  try {
    const context = await ledger.context("receipt", "Confirmation review");
    const judge = createJevJudge({ gateway: ledger.gateway, key });
    let failures = 0;
    const cases = [...confirm, ...leaveOpen];
    for (const [index, task] of cases.entries()) {
      let score: number | undefined;
      const result = await requiresConfirmation({
        ...context,
        task,
        judge: {
          name: "jev",
          async ask(request) {
            const answer = await judge.ask(request);
            score = answer.pending?.noul;
            return answer;
          },
        },
      });
      const expected = confirm.includes(task);
      if (score === undefined || result !== expected) failures++;
      console.log(JSON.stringify({ type: "case", index, task, expected, score, result }));
    }
    await ledger.finish(context.runId, failures === 0);
    console.log(JSON.stringify({ type: "summary", cases: cases.length, failures }));
    if (failures) process.exitCode = 1;
  } finally {
    await ledger.close();
  }
}

if (import.meta.main) await evaluate();
