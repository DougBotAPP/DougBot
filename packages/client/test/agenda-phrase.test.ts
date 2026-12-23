import { describe, expect, test } from "bun:test";
import { phraseAt, phraseKey, readPhrase } from "../src/lib/agenda-phrase";

// A Monday.
const now = new Date(2026, 11, 21, 10, 20);
const projects = [
  { id: "p1", name: "Financeiro" },
  { id: "p2", name: "Casa Nova" },
  { id: "p3", name: "Casa" },
];
const agents = [{ id: "a1", name: "Rosa", handle: "rosa" }];
const read = (text: string, language = "pt-BR") => {
  const { marks: _m, ...p } = readPhrase(text, { now, language, projects, agents });
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v !== null));
};
const repeat = (text: string, language = "pt-BR") => readPhrase(text, { now, language, projects, agents }).repeat;
const at = (h: number, m = 0) => h * 60 + m;

describe("a task as one says it (docs/adr/doug-0222-agenda.md)", () => {
  test("Portuguese: the day, the time, how long, the project", () => {
    expect(read("Ligar pro contador às 16h")).toEqual({ title: "Ligar pro contador", time: at(16) });
    expect(read("ligar pro contador amanhã às 15h30 por 45 min #financeiro")).toEqual({
      title: "Ligar pro contador",
      day: "2026-12-22",
      time: at(15, 30),
      minutes: 45,
      projectId: "p1",
    });
    expect(read("reunião na sexta às 3 da tarde")).toEqual({ title: "Reunião", day: "2026-12-25", time: at(15) });
    expect(read("reunião às 4")).toEqual({ title: "Reunião", time: at(16) });
    expect(read("dentista dia 5 ao meio-dia")).toEqual({ title: "Dentista", day: "2027-01-05", time: at(12) });
    expect(read("pagar boleto 28/12")).toEqual({ title: "Pagar boleto", day: "2026-12-28" });
    expect(read("viagem 10 de janeiro")).toEqual({ title: "Viagem", day: "2027-01-10" });
    expect(read("cobrar em 3 dias")).toEqual({ title: "Cobrar", day: "2026-12-24" });
    expect(read("planejar semana que vem")).toEqual({ title: "Planejar", day: "2026-12-28" });
    expect(read("ligar depois de amanhã de manhã")).toEqual({ title: "Ligar", day: "2026-12-23", time: at(9) });
    expect(read("gravar vídeo por 2h")).toEqual({ title: "Gravar vídeo", minutes: 120 });
    expect(read("gravar vídeo por 1h30")).toEqual({ title: "Gravar vídeo", minutes: 90 });
    expect(read("ligar às quatro e meia")).toEqual({ title: "Ligar", time: at(16, 30) });
    expect(read("enviar proposta urgente")).toEqual({ title: "Enviar proposta", priority: "high" });
    expect(read("capa nova @rosa")).toEqual({ title: "Capa nova", agentId: "a1" });
    expect(read("comprar tinta #casa nova")).toEqual({ title: "Comprar tinta", projectId: "p2" });
  });

  test("Portuguese: what comes back, from its first day", () => {
    expect(read("mandar relatório toda sexta às 9h")).toEqual({
      title: "Mandar relatório",
      day: "2026-12-25",
      time: at(9),
      repeat: { freq: "weekly", byWeekday: ["FR"] },
    });
    expect(read("treino toda segunda e quinta").repeat).toEqual({ freq: "weekly", byWeekday: ["MO", "TH"] });
    expect(read("conferir o caixa todo dia")).toEqual({
      title: "Conferir o caixa",
      day: "2026-12-21",
      repeat: { freq: "daily" },
    });
    expect(read("fechar o mês todo dia 5")).toMatchObject({ day: "2027-01-05", repeat: { byMonthDay: [5] } });
    expect(read("limpar a cada 2 semanas").repeat).toEqual({ freq: "weekly", interval: 2 });
    expect(repeat("bater ponto dias úteis")?.byWeekday).toHaveLength(5);
  });

  test("words that only look like a date stay in the title", () => {
    for (const text of [
      "Pedir segunda via do boleto",
      "Revisar as 5 planilhas",
      "Comprar café da manhã",
      "Falar com 3 clientes",
      "Marcar o terço",
      "Ler 1984",
    ])
      expect(read(text)).toEqual({ title: text });
  });

  test("a piece the person undid is words again", () => {
    const first = readPhrase("ligar amanhã", { now, language: "pt" });
    const mark = first.marks[0];
    if (!mark) throw new Error("no mark");
    const again = readPhrase("ligar amanhã", { now, language: "pt", ignore: new Set([phraseKey(mark)]) });
    expect([again.title, again.day]).toEqual(["Ligar amanhã", null]);
  });

  test("English", () => {
    expect(read("call the bank tomorrow at 3pm for 45 min", "en")).toEqual({
      title: "Call the bank",
      day: "2026-12-22",
      time: at(15),
      minutes: 45,
    });
    expect(read("send report every friday at 9", "en")).toMatchObject({
      title: "Send report",
      day: "2026-12-25",
      time: at(9),
    });
    expect(read("pay rent Jan 5", "en").title).toBe("Pay rent Jan 5");
    expect(read("pay rent on january 5", "en")).toEqual({ title: "Pay rent", day: "2027-01-05" });
    expect(read("review 14:30", "en")).toEqual({ title: "Review", time: at(14, 30) });
    expect(repeat("standup every weekday", "en")?.byWeekday).toHaveLength(5);
  });

  test("Spanish, where mañana is tomorrow and la mañana the morning", () => {
    expect(read("llamar al contador mañana a las 4 de la tarde", "es")).toEqual({
      title: "Llamar al contador",
      day: "2026-12-22",
      time: at(16),
    });
    expect(read("informe todos los viernes", "es")).toMatchObject({ day: "2026-12-25" });
    expect(read("gimnasio el jueves por la mañana", "es")).toEqual({
      title: "Gimnasio",
      day: "2026-12-24",
      time: at(9),
    });
  });

  test("another language reads the figures", () => {
    expect(read("Anruf 14:30", "de")).toEqual({ title: "Anruf", time: at(14, 30) });
    expect(read("会议 14:30", "ja")).toEqual({ title: "会议", time: at(14, 30) });
  });

  test("another time takes the place of the one said", () => {
    const text = "Ligar às 15h pro banco";
    const p = readPhrase(text, { now, language: "pt-BR" });
    const next = phraseAt(text, p, at(14, 15), "pt-BR");
    expect(next).toBe("Ligar às 14:15 pro banco");
    expect(readPhrase(next, { now, language: "pt-BR" }).time).toBe(at(14, 15));
    const bare = phraseAt("Ligar", readPhrase("Ligar", { now, language: "pt-BR" }), at(9), "pt-BR");
    expect(readPhrase(bare, { now, language: "pt-BR" }).time).toBe(at(9));
  });
});
