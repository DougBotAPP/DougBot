import { join } from "node:path";
import { observeSnapshot, type ScreenSurface } from "../../src/screen";

export const tasks = {
  filter: { prompt: "Filtre a fila para mostrar apenas os chamados urgentes.", receipt: "Urgentes: T-172, T-217" },
  settings: {
    prompt: "Salve as preferências com o nome Bia, frequência semanal e alertas apenas no celular, sem e-mail.",
    receipt: "Salvo: Bia | Semanal | Celular",
  },
  ticket: { prompt: "Abra o chamado T-127, atribua a Lia e confirme a atribuição.", receipt: "Atribuído: T-127 → Lia" },
} as const;
export type Task = keyof typeof tasks;

export interface Workbench extends ScreenSurface {
  verified(): boolean;
  version: string;
  close(): Promise<void>;
}

export async function openWorkbench(task: Task): Promise<Workbench> {
  const driver = Bun.spawn(["python3", "-B", join(import.meta.dir, "headless.py"), task], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: "C.UTF-8" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = driver.stdout.getReader();
  const close = async () => {
    driver.stdin.end();
    const timer = setTimeout(() => driver.kill("SIGKILL"), 2000);
    await driver.exited;
    clearTimeout(timer);
  };
  async function read<Result>(timeoutMs: number, command?: object): Promise<Result> {
    const timer = setTimeout(() => driver.kill("SIGKILL"), timeoutMs);
    try {
      if (command) {
        driver.stdin.write(`${JSON.stringify(command)}\n`);
        await driver.stdin.flush();
      }
      const decoder = new TextDecoder();
      let line = "";
      while (!line.endsWith("\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("browser_closed");
        line += decoder.decode(chunk.value, { stream: true });
      }
      return JSON.parse(line);
    } finally {
      clearTimeout(timer);
    }
  }
  let version: string;
  try {
    ({ version } = await read<{ version: string }>(15_000));
  } catch (error) {
    await close();
    throw error;
  }
  let verified = false;
  async function snapshot(command: object) {
    const response = await read<{ text: string; receipt: string } | { error: string }>(5000, command);
    if ("error" in response) return null;
    verified = response.receipt === tasks[task].receipt;
    return observeSnapshot({ text: response.text, url: "https://workbench.invalid/" });
  }
  return {
    close,
    version,
    verified: () => verified,
    async observe() {
      const observation = await snapshot({ op: "observe" });
      if (!observation) throw new Error("observation_failed");
      return observation;
    },
    async perform(action) {
      const observation = await snapshot({ op: "act", action });
      return observation
        ? { ok: true, observation }
        : { ok: false, error: "Action not supported or target unavailable" };
    },
    async capture() {
      const { data } = await read<{ data?: string }>(5000, { op: "capture" });
      const viewport = { width: 1024, height: 720 };
      return data ? { data, viewport, ...viewport } : null;
    },
  };
}
