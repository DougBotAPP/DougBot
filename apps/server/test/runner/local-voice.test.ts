import { expect, test } from "bun:test";
import { localButton, localVoice, uniqueButton } from "../../runner/local-voice";

const target = { role: "button", name: "Pesquisar", ref_id: "@s1:e1" };
const tree = (...children: unknown[]) => ({ complete: true, tree: { children } });
test("local commands require explicit navigation and one enabled target", () => {
  expect(localButton("Clica no botão pesquisar.")).toEqual({ label: "pesquisar", action: "click" });
  expect(localButton("Point to the Search button")?.action).toBe("hover");
  for (const phrase of [
    "Não clique no botão pesquisar",
    "Clique em pesquisar?",
    "Clique para pesquisar",
    "Click to search",
    "Clique em enviar",
    "Clique pesquisar ou voltar",
    "Clica em pesquisar, digo, voltar",
  ])
    expect(localButton(phrase)).toBeUndefined();
  expect(uniqueButton(tree(target), "pesquisar")).toBe(target.ref_id);
  for (const d of [
    tree(target, target),
    tree({ disabled: true, children: [target] }),
    tree({ ...target, states: ["hidden"] }),
    { complete: false, tree: target },
  ])
    expect(uniqueButton(d, "pesquisar")).toBeUndefined();
});
async function turn(words = "Clique em Pesquisar") {
  const calls: string[] = [];
  let permitted = true;
  const stream = localVoice({
    app: "pcmanfm",
    agent: { id: "a", handle: "a" },
    org: "o",
    allowed: () => permitted,
    recognize: async () => words,
    report: (r) => calls.push(r.kind),
    apps: {
      warmNavigation() {},
      async run(_agent, req) {
        calls.push(String(req.command));
        return { ok: true, data: tree(target) };
      },
    },
  });
  function frames(n: number, loud = false) {
    for (let i = 0; i < n; i++) stream.push(Buffer.alloc(960, loud ? 10 : 0));
  }
  frames(45);
  frames(15, true);
  frames(6);
  await Bun.sleep(1);
  frames(11);
  await Bun.sleep(1);
  return {
    calls,
    frames,
    stream,
    revoke() {
      permitted = false;
    },
  };
}
test("a prepared snapshot cannot click before 360 ms, nor after correction, stop or revocation", async () => {
  for (const mode of ["success", "correct", "revoke", "stop"]) {
    const t = await turn();
    expect(t.calls).toEqual(["snapshot"]);
    if (mode === "revoke") t.revoke();
    if (mode === "stop") t.stream.stop();
    t.frames(1, mode === "correct");
    t.frames(20);
    await Bun.sleep(1);
    expect(t.calls).toEqual(mode === "success" ? ["snapshot", "click", "click"] : ["snapshot"]);
    t.stream.stop();
  }
});
test("conversation cannot act on a speculative local read", async () => {
  const t = await turn("Como vai?");
  t.frames(5);
  await Bun.sleep(1);
  expect(t.calls).toEqual(["snapshot", "talk"]);
  t.stream.stop();
});
