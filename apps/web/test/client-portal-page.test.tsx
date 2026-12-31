import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@dougbot/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ClientPortalPage } from "@/pages/ClientPortalPage";
import { settle } from "./render";

// The client's page in the team portal's structure (docs/adr/doug-0105-client-portal-loop.md §4): what waits on the
// client by type, a post opened as Instagram shows it (which tells the server it was seen), and the decisions it sends.

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

const post = (over: Record<string, unknown>) => ({
  id: "p1",
  title: "Campanha de Verão",
  type: "carousel",
  status: "sent",
  caption: "Legenda do post #verao",
  version: 1,
  versions: [
    {
      version: 1,
      at: "2026-12-01T12:00:00Z",
      note: null,
      cover: null,
      media: [
        { id: "f1", kind: "image", name: "1.png" },
        { id: "f2", kind: "image", name: "2.png" },
      ],
    },
  ],
  marks: [],
  history: [{ id: "h1", kind: "sent", at: "2026-12-01T12:00:00Z", version: 1, by: null, text: null }],
  scheduledFor: null,
  publishedAt: null,
  postUrl: null,
  updatedAt: "2026-12-01T12:00:00Z",
  can: { mark: true, approve: true },
  ...over,
});

function serve(posts: unknown[], source: string | null = null, extra: Record<string, unknown> = {}) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body });
    if (url === "/p/api/tok-123") {
      return Response.json({
        source,
        team: { name: "Estúdio Farol" },
        client: { name: "Café Aurora", handle: "cafeaurora", logo: false },
        posts,
        ...extra,
        notices: [{ id: "n1", kind: "new_post", postId: "p1", version: 1, at: "2026-12-01T12:00:00Z", read: false }],
      });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;
  return calls;
}

describe("the client's page", () => {
  test("lists what waits by type, opens a post as Instagram shows it, and approves the version on screen", async () => {
    const calls = serve([post({}), post({ id: "p2", title: "Reel do menu", type: "reel" })]);
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(view.getAllByText(/Carross|Carousel/).length).toBeGreaterThan(0);
    expect(view.getByText("Campanha de Verão")).toBeTruthy();
    expect(view.getByText("Reel do menu")).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /(Revisar|Review) Campanha de Verão/ }));
    });
    await settle(3);
    // Opening it is the client seeing it.
    expect(calls.some((c) => c.url === "/p/api/tok-123/posts/p1/open" && c.method === "POST")).toBe(true);
    expect(view.container.querySelector(".ig .ig-head")?.textContent).toContain("cafeaurora");
    expect(view.container.querySelectorAll(".ig-slide img")).toHaveLength(2);

    await act(async () => {
      fireEvent.click(view.getAllByRole("button", { name: /^(Aprovar|Approve)$/ })[0] as HTMLElement);
    });
    await settle(3);
    const approve = calls.find((c) => c.url === "/p/api/tok-123/posts/p1/approve");
    expect(approve?.method).toBe("POST");
    expect(JSON.parse(String(approve?.body))).toMatchObject({ version: 1 });
  });

  test("a client's drafts read as drafts and go together with one tap", async () => {
    const calls = serve([
      post({
        marks: [
          {
            id: "m1",
            version: 1,
            page: 1,
            x: 0.5,
            y: 0.5,
            atSeconds: null,
            text: "Título maior",
            voice: null,
            attachments: [],
            links: [],
            sentAt: null,
            at: "2026-12-01T12:10:00Z",
            by: "client",
          },
        ],
      }),
    ]);
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    await act(async () => {
      fireEvent.click(view.getByRole("button", { name: /(Revisar|Review) Campanha de Verão/ }));
    });
    await settle(3);
    expect(view.getByText("Título maior")).toBeTruthy();
    expect(view.container.querySelector(".cp-pin[data-draft]")).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.getAllByRole("button", { name: /(Enviar ajuste|Send change)/ })[0] as HTMLElement);
    });
    await settle(3);
    expect(calls.some((c) => c.url === "/p/api/tok-123/posts/p1/send" && c.method === "POST")).toBe(true);
  });

  const open = async (over: Record<string, unknown> = {}) => {
    const calls = serve([post(over)]);
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    const press = async (name: RegExp) => {
      await act(async () => {
        fireEvent.click(view.getAllByRole("button", { name })[0] as HTMLElement);
      });
      await settle(3);
    };
    await press(/(Revisar|Review) Campanha de Verão/);
    const sent = (path: string) => calls.find((c) => c.url === `/p/api/tok-123/posts/p1/${path}`)?.body as FormData;
    return { view, press, sent, calls };
  };
  const ASK = /^(Pedir ajuste|Ask for a change)$/;
  const SEND = /^(Enviar pedido|Send request)$/;

  test("asking for a change is a button beside the approval that opens a box to write in: words alone are enough", async () => {
    const { view, press, sent, calls } = await open();
    const ask = view.getByRole("button", { name: ASK });
    expect(ask.className).not.toContain("link");
    expect(ask.parentElement).toBe(view.getByRole("button", { name: /^(Aprovar|Approve)$/ }).parentElement);
    await press(ASK);
    // Nothing said: refused here, in words.
    await press(SEND);
    expect(view.getByRole("alert").textContent).toMatch(/(grave um áudio|record it)/);
    expect(calls.some((c) => c.url.endsWith("/request"))).toBe(false);
    fireEvent.change(view.getByRole("textbox", { name: /(O que precisa mudar|What needs to change)/ }), {
      target: { value: "Fundo mais claro" },
    });
    await press(SEND);
    expect(sent("request").get("text")).toBe("Fundo mais claro");
    expect(sent("request").get("voice")).toBeNull();
    expect(view.queryByRole("dialog")).toBeNull();
  });

  test("marking a point is an option of the request, and takes along what was already said", async () => {
    const { view, press, sent } = await open();
    await press(ASK);
    fireEvent.change(view.getByRole("textbox", { name: /(O que precisa mudar|What needs to change)/ }), {
      target: { value: "Título maior" },
    });
    await press(/(Marcar um ponto na arte|Mark a point on the art)/);
    expect(view.getByText(/(Toque no ponto|Tap the point)/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.container.querySelector(".ig-slide img") as HTMLElement);
    });
    const where = view.getByRole("dialog").querySelector(".cp-wherecard.ac-faceline");
    expect(where?.querySelector(".cp-wherecard__thumb .cp-pin--mini")).toBeTruthy();
    expect(where?.querySelector(".ac-captop")?.textContent).toContain("1");
    const box = view.getByRole("textbox", { name: /(neste ponto|change here)/ }) as HTMLTextAreaElement;
    expect(box.value).toBe("Título maior");
    await press(/^(Salvar ajuste|Save change)$/);
    expect(sent("marks").get("text")).toBe("Título maior");
    expect(sent("marks").get("page")).toBe("1");
  });

  test("a video keeps marking its moment, beside the request", async () => {
    const media = [{ id: "v1", kind: "video", name: "a.mp4" }];
    const { view, press } = await open({ type: "reel", versions: [{ ...post({}).versions[0], media }] });
    expect(view.getByRole("button", { name: ASK })).toBeTruthy();
    await press(/^(Ajuste aqui|Change here)$/);
    expect(view.getByRole("textbox", { name: /(neste momento|this moment)/ })).toBeTruthy();
  });

  test("a general request takes a recording: kept to hear or delete, and enough alone", async () => {
    const w = window as unknown as Record<string, unknown>;
    const g = globalThis as unknown as Record<string, unknown>;
    const before = { MediaRecorder: g.MediaRecorder, AudioContext: g.AudioContext };
    const mic = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
    class FakeRecorder {
      static isTypeSupported = (type: string) => type === "audio/webm";
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        this.ondataavailable?.({ data: new Blob(["som"], { type: "audio/webm" }) });
        this.onstop?.();
      }
    }
    class FakeAudio {
      resume = async () => undefined;
      close = async () => undefined;
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (b: Float32Array) => b.fill(0.5) });
      createMediaStreamSource = () => ({ connect: () => undefined });
    }
    g.MediaRecorder = w.MediaRecorder = FakeRecorder;
    g.AudioContext = w.AudioContext = FakeAudio;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [] }) },
    });
    try {
      const { view, press, sent } = await open();
      await press(ASK);
      const record = async () => {
        await press(/^(Gravar áudio|Record audio)$/);
        expect(view.getByRole("button", { name: SEND }).hasAttribute("disabled")).toBe(true);
        await act(() => Bun.sleep(900));
        await press(/^(Parar e guardar o áudio|Stop and keep the audio)$/);
      };
      await record();
      expect(view.getByRole("button", { name: /^(Ouvir|Listen)$/ })).toBeTruthy();
      await press(/^(Apagar o áudio|Delete the audio)$/);
      expect(view.queryByRole("button", { name: /^(Ouvir|Listen)$/ })).toBeNull();
      await record();
      await press(SEND);
      const form = sent("request");
      expect(form.get("text")).toBe("");
      expect((form.get("voice") as File).name).toBe("nota.webm");
      expect(Number(form.get("seconds"))).toBeGreaterThan(0.7);
      expect(String(form.get("wave")).split(",").length).toBeGreaterThan(1);
    } finally {
      Object.assign(g, before);
      Object.assign(w, before);
      if (mic) Object.defineProperty(navigator, "mediaDevices", mic);
      else Reflect.deleteProperty(navigator, "mediaDevices");
    }
  });

  test("offers the server's source in one quiet link, where the server offers it", async () => {
    const source = "https://doug.example.com/source/dougbot-source-abc.tar.gz";
    const name = /^(Código-fonte|Source code)$/;
    serve([post({})], source);
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(view.getAllByRole("link", { name }).map((a) => a.getAttribute("href"))).toEqual([source]);
    cleanup();
    serve([post({})]);
    const without = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(without.queryByRole("link", { name })).toBeNull();
  });

  test("a link that names nothing says so", async () => {
    globalThis.fetch = (async () => new Response("Not found", { status: 404 })) as unknown as typeof fetch;
    const view = render(<ClientPortalPage token="tok-gone" />);
    await settle(4);
    expect(view.getByText(/(Este link não abre nada|This link doesn't open anything)/)).toBeTruthy();
  });

  test("a team that turned Gestão off: a neutral page, not a dead link, and it opens again when they turn it on", async () => {
    globalThis.fetch = (async () =>
      Response.json({ error: { code: "portal.paused", message: "" } }, { status: 404 })) as unknown as typeof fetch;
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(view.getByText(/(Esta página não está disponível agora|This page isn't available right now)/)).toBeTruthy();
    expect(view.queryByRole("button")).toBeNull();
    serve([post({})]);
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await settle(4);
    expect(view.getAllByText(/Café Aurora/).length).toBeGreaterThan(0);
  });
});

test("the agency mark and report use only the client's own page and open the period's publications", async () => {
  const logo = "data:image/png;base64,AAAA";
  const calls = serve(
    [
      post({ status: "published", publishedAt: "2026-12-01T10:00:00Z" }),
      post({ id: "old", title: "Campanha antiga", status: "published", publishedAt: "2026-10-01T10:00:00Z" }),
    ],
    null,
    {
      team: { name: "Estúdio Sol", logo, primary: "#ffffff", accent: "#252525" },
      report: {
        from: "2026-11-02T10:00:00Z",
        to: "2026-12-02T10:00:00Z",
        current: { sent: 2, changes: 1, approved: 1, published: 1 },
        previous: { sent: 12, changes: 7, approved: 10, published: 8 },
      },
    },
  );
  const view = render(<ClientPortalPage token="tok-123" />);
  await settle(4);
  expect(view.container.querySelector(".cp-brand img")?.getAttribute("src")).toBe(logo);
  expect(view.container.querySelector<HTMLElement>(".cp")?.style.getPropertyValue("--cp-primary")).toBe("#ffffff");
  await act(async () => fireEvent.click(view.getByRole("button", { name: /Relatório|Results|Resumo/ })));
  expect(view.container.querySelector(".cp-results")?.textContent).toContain("12");
  expect(view.queryByText("Campanha antiga")).toBeNull();
  expect(calls.map((c) => c.url)).toEqual(["/p/api/tok-123"]);
  await act(async () => fireEvent.click(view.getByText("Campanha de Verão")));
  await settle(3);
  expect(calls.some((c) => c.url === "/p/api/tok-123/posts/p1/open")).toBe(true);
});

test("the shared results link opens an empty report and changing tokens clears it before the next reply", async () => {
  const previous = window.location.href;
  try {
    window.history.replaceState(null, "", "#resultados");
    const counts = { sent: 0, changes: 0, approved: 0, published: 0 };
    serve([], null, {
      report: { from: "2026-11-02T10:00:00Z", to: "2026-12-02T10:00:00Z", current: counts, previous: counts },
    });
    const view = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(view.container.querySelector(".cp-results")).toBeTruthy();
    expect(view.getByText(/Ainda não há publicações|Nothing was published/)).toBeTruthy();
    globalThis.fetch = (async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    view.rerender(<ClientPortalPage token="another" />);
    expect(view.container.querySelector(".cp-results")).toBeNull();
    expect(document.title).not.toContain("Café Aurora");
    await settle(2);
  } finally {
    window.history.replaceState(null, "", previous);
  }
});

test("client portal theme toggle works on desktop and mobile, defaults to dark, and stays isolated from the team app key", async () => {
  localStorage.removeItem("dougbot.portal.theme");
  localStorage.setItem("agentes.theme", "light");
  const originalMatchMedia = window.matchMedia;
  try {
    // Desktop: segmented control in sidebar footer near "Enviado por"
    window.matchMedia = ((q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    serve([post({})]);
    const desktop = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(desktop.container.querySelector(".cp-side__foot .cp-side__theme")).toBeTruthy();

    await act(async () => {
      fireEvent.click(desktop.getByRole("radio", { name: /^(Claro|Light)$/ }));
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("dougbot.portal.theme")).toBe("light");
    expect(localStorage.getItem("agentes.theme")).toBe("light");

    await act(async () => {
      fireEvent.click(desktop.getByRole("radio", { name: /^(Escuro|Dark)$/ }));
    });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("dougbot.portal.theme")).toBeNull();
    expect(localStorage.getItem("agentes.theme")).toBe("light");
    desktop.unmount();

    // Mobile: icon button in top bar next to the notification bell
    window.matchMedia = ((q: string) => ({
      matches: q.includes("max-width: 767px"),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    const mobile = render(<ClientPortalPage token="tok-123" />);
    await settle(4);
    const actions = mobile.container.querySelector(".cp-top__actions");
    expect(actions?.querySelectorAll(".cp-iconbtn")).toHaveLength(2);
    const toggleBtn = mobile.getByRole("button", { name: /Mudar para tema claro|Switch to light theme/ });
    await act(async () => {
      fireEvent.click(toggleBtn);
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(localStorage.getItem("dougbot.portal.theme")).toBe("light");
    mobile.unmount();
  } finally {
    window.matchMedia = originalMatchMedia;
    localStorage.removeItem("dougbot.portal.theme");
    localStorage.removeItem("agentes.theme");
  }
});
