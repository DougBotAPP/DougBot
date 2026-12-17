import { expect, test } from "bun:test";
import {
  captionOptionsOf,
  combineCaption,
  correctionText,
  deliveryOf,
  restoreHunk,
  restoreKind,
  revisionHunks,
  workKindOf,
} from "../src/lib/copy-craft";

test("copy only the delivery: no introduction, no explanation, no offer to adjust", () => {
  const reply = [
    "Claro! Aqui está a legenda para o post do café:",
    "Hoje o café sai por R$ 12 ☕\nPassa aqui e prova o novo blend.\n\n#cafe #manha",
    "**Por que funciona:**",
    "- Começa pelo preço\n- Fecha com convite",
    "Quer que eu faça uma versão mais curta?",
  ].join("\n\n");
  expect(deliveryOf(reply)).toBe("Hoje o café sai por R$ 12 ☕\nPassa aqui e prova o novo blend.\n\n#cafe #manha");
});

test("an e-mail keeps its subject and signature; a plain delivery has nothing to leave out", () => {
  const email =
    "Segue o e-mail:\n\nAssunto: Reunião amanhã\n\nOi, Ana,\n\nConfirmo às 10h.\n\nAbraço,\nBia\n\nSe quiser, ajusto o tom.";
  expect(deliveryOf(email)).toBe("Assunto: Reunião amanhã\n\nOi, Ana,\n\nConfirmo às 10h.\n\nAbraço,\nBia");
  expect(deliveryOf("Hoje o café sai por R$ 12 ☕")).toBeNull();
  // A caption that ends asking its readers something stays whole.
  expect(deliveryOf("Novo blend chegou.\n\nE você, já provou?")).toBeNull();
});

test("quotes around the delivery and one fenced block among chatter", () => {
  expect(deliveryOf('Aqui vai:\n\n"Bom dia! O café está pronto."')).toBe("Bom dia! O café está pronto.");
  expect(deliveryOf("Pronto, a mensagem:\n\n```\nOi! Seu pedido saiu.\n```\n\nPosso mandar?")).toBe(
    "Oi! Seu pedido saiu.",
  );
});

test("caption options are cut in a start and an end, hashtags with the end", () => {
  const reply = [
    "Fiz três opções:",
    "**Opção 1:** O café da manhã mudou. Agora tem blend novo toda semana. #cafe",
    "**Opção 2 – mais curta**\nAcordou? O café já está pronto. Vem provar antes das 10h.",
    "Opção 3: Tem café coado na hora. E pão de queijo saindo do forno.",
    "Quer que eu ajuste alguma?",
  ].join("\n\n");
  const options = captionOptionsOf(reply);
  expect(options.map((o) => o.label)).toEqual(["Opção 1", "Opção 2", "Opção 3"]);
  expect(options[0]?.start).toBe("O café da manhã mudou.");
  expect(options[0]?.end).toBe("Agora tem blend novo toda semana. #cafe");
  expect(options[2]?.end).toBe("E pão de queijo saindo do forno.");
  const [first, second] = options;
  if (!first || !second) throw new Error("no options");
  expect(combineCaption(first, second)).toBe("O café da manhã mudou. Vem provar antes das 10h.");
});

test("a numbered list is options only where the reply says so", () => {
  const steps =
    "1. Abra o app e entre na conta. Depois vá em ajustes.\n2. Toque em pagamentos e escolha Pix. Confirme.";
  expect(captionOptionsOf(steps)).toEqual([]);
  const captions = `Duas legendas:\n\n1. Sexta tem música ao vivo. Chega cedo e garante a mesa.\n2. A noite é nossa. Reserve pelo link da bio.`;
  const options = captionOptionsOf(captions);
  expect(options).toHaveLength(2);
  const [one, two] = options;
  if (!one || !two) throw new Error("no options");
  expect(combineCaption(two, one)).toBe("A noite é nossa. Chega cedo e garante a mesa.");
});

test("take one detail back from an earlier version and keep every other edit", () => {
  const before = "Hoje o café sai por R$ 10 ☕ Passa aqui cedo.";
  const now = "Hoje o cappuccino sai por R$ 12 ☕ Passa aqui cedo!";
  const hunks = revisionHunks(before, now);
  expect(hunks.map((h) => [h.before, h.now])).toEqual([
    ["café", "cappuccino"],
    ["10", "12"],
    ["cedo.", "cedo!"],
  ]);
  const price = hunks[1];
  if (!price) throw new Error("no hunk");
  expect(restoreHunk(now, price)).toBe("Hoje o cappuccino sai por R$ 10 ☕ Passa aqui cedo!");
  expect(restoreKind(price)).toBe("swap");
  const [added] = revisionHunks("Bom dia.", "Bom dia, Ana.");
  const [removed] = revisionHunks("Oi Ana, tudo bem?", "Oi, tudo bem?");
  if (!added || !removed) throw new Error("no hunk");
  expect(restoreKind(added)).toBe("swap");
  expect(restoreHunk("Oi, tudo bem?", removed)).toBe("Oi Ana, tudo bem?");
  expect(revisionHunks("igual", "igual")).toEqual([]);
});

test("restoring each detail one at a time from the right end always rebuilds the earlier version", () => {
  const before = "Linha um\nLinha dois com emoji 👨‍👩‍👧 aqui\nFim.";
  const now = "Linha 1\nLinha dois com 🎉 aqui e mais\nFim!";
  let text = now;
  for (const h of revisionHunks(before, now).reverse()) text = restoreHunk(text, h);
  expect(text).toBe(before);
});

test("the kind of work comes from the person's words first, then the reply; the handle leaves the correction", () => {
  expect(workKindOf("tira os emojis da legenda", "Oi")).toBe("caption");
  expect(workKindOf("mais formal", "Assunto: Proposta")).toBe("email");
  expect(workKindOf("mais curto", "Oi!")).toBeNull();
  expect(correctionText("@ada Troque 10 por 12")).toBe("Troque 10 por 12");
});

test("copy keeps a headline ending in a colon, even after the agent's introduction", () => {
  const post = "Neste domingo no Café Aurora:\n\nBrunch das 9h às 14h.";
  expect(deliveryOf(post)).toBeNull();
  expect(deliveryOf("Aqui vai a legenda:\n\n" + post)).toBe(post);
  expect(deliveryOf("**Legenda:**\n\n" + post)).toBe(post);
});
