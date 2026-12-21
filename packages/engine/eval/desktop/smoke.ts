import { modelInfo, setOpenRouterModels, systemText, textOf } from "@dougbot/providers";
import { createFakeProvider } from "@dougbot/providers/testing";
import type { ScreenStep } from "../../src/screen";
import { models } from "./routes";

export function smoke() {
  const mercury = modelInfo(models.mercury);
  if (!mercury) throw new Error("missing_mercury");
  setOpenRouterModels({ [models.throughput]: { ...mercury, provider: "openrouter" } });
  const fake = createFakeProvider((request) => {
    const prompt = textOf(request.messages[0]?.content ?? "");
    const page = prompt.split("The page now:").at(-1) ?? "";
    const steps: ScreenStep[] = [];
    if (page.includes('"Fila de atendimento"') && !page.includes("Urgentes:")) {
      steps.push({ do: "click", target: "Urgentes" });
    } else if (page.includes('"Preferências de alertas"') && !page.includes("Salvo:")) {
      steps.push(
        { do: "fill", target: "Nome de exibição", text: "Bia" },
        page.includes('radio "Semanal"')
          ? { do: "click", target: "Semanal" }
          : { do: "select", target: "Frequência", value: "Semanal" },
        { do: "uncheck", target: "E-mail" },
        { do: "check", target: "Celular" },
        { do: "click", target: "Salvar" },
      );
    } else if (page.includes('"Distribuição de chamados"') && !page.includes("Atribuído:")) {
      const radio = page.includes('radio "Lia"');
      if (radio || page.includes('combobox "Responsável"')) {
        steps.push(radio ? { do: "click", target: "Lia" } : { do: "select", target: "Responsável", value: "Lia" });
        steps.push({ do: "click", target: "Confirmar atribuição" });
      } else {
        steps.push({ do: "click", target: "Abrir T-127" });
      }
    }
    const last = steps.at(-1);
    if (last && !systemText(request.system).includes("No judge is available"))
      last.expect = "The page shows the result.";
    return { chunks: [JSON.stringify(last ? { steps } : { done: "OK" })] };
  });
  return {
    keys: {
      openai: crypto.randomUUID(),
      inception: crypto.randomUUID(),
      jev: crypto.randomUUID(),
      openrouter: `sk-or-${crypto.randomUUID()}`,
    },
    adapters: { openai: fake, inception: fake, openrouter: fake },
    http: (async () =>
      Response.json({ answers: { holds: { noul: 1 } }, usage: { input_tokens: 123 } })) as unknown as typeof fetch,
  };
}
