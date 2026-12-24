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

function serve(posts: unknown[], source: string | null = null) {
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
  const adjusted = () => {
    const first = post({}).versions[0];
    const v2 = {
      ...first,
      version: 2,
      media: [
        { id: "g1", kind: "image", name: "3.png" },
        { id: "g2", kind: "image", name: "4.png" },
      ],
    };
    const pin = {
      id: "m1",
      version: 1,
      page: 2,
      x: 0.6,
      y: 0.42,
      atSeconds: null,
      text: "Abrimos às 8h.",
      voice: null,
      attachments: [],
      links: [],
      sentAt: "2026-12-01T14:00:00Z",
      at: "2026-12-01T14:00:00Z",
      by: "client",
    };
    return {
      status: "adjusted",
      version: 2,
      versions: [first, v2],
      marks: [
        pin,
        { ...pin, id: "m2", page: 1, text: "Clarear o fundo." },
        { ...pin, id: "m3", sentAt: null, text: "Rascunho antigo" },
      ],
    };
  };

  test("compares the requested slide, zooms both images and only approves the current version", async () => {
    const { view, press, calls } = await open(adjusted());
    const pictures = () =>
      [...view.container.querySelectorAll(".cp-pair__frame img")].map((el) => el.getAttribute("alt"));
    expect(pictures()).toEqual(["2.png", "4.png"]);
    expect(view.getByText("Abrimos às 8h.")).toBeTruthy();
    expect(view.container.querySelectorAll(".cp-pair__detail img")).toHaveLength(2);
    await press(/Próximo pedido|Next request/);
    expect(view.getByText("Clarear o fundo.")).toBeTruthy();
    expect(pictures()).toEqual(["1.png", "3.png"]);
    await press(/Próximo pedido|Next request/);
    expect(pictures()).toEqual(["2.png", "4.png"]);
    const select = async (name: RegExp) => {
      await act(async () => fireEvent.click(view.getByRole("radio", { name })));
      await settle(3);
    };
    await select(/^V1$/);
    expect(view.container.querySelector(".cp-pair")).toBeNull();
    expect(view.queryByRole("button", { name: /^(Aprovar|Approve) V/ })).toBeNull();
    await select(/^V2$/);
    expect(view.container.querySelectorAll(".ig-slide img")).toHaveLength(2);
    await select(/Comparar|Compare/);
    await press(/^(Aprovar|Approve) V2$/);
    const approved = calls.find((c) => c.url.endsWith("/approve"));
    expect(JSON.parse(String(approved?.body))).toMatchObject({ version: 2 });
  });

  test("keeps comparison on reopening a seen post, including missing slides and read-only access", async () => {
    const a = adjusted();
    const { view, press } = await open({
      ...a,
      status: "seen",
      versions: [a.versions[0], { ...a.versions[1], media: [{ id: "g1", kind: "image", name: "3.png" }] }],
      can: { approve: false, mark: false },
    });
    expect(view.getByText(/Sem este slide|Slide not present/)).toBeTruthy();
    expect(view.queryByRole("button", { name: /^(Aprovar|Approve) V/ })).toBeNull();
    await press(/Slide anterior|Previous slide/);
    expect(view.container.querySelectorAll(".cp-pair__frame img")).toHaveLength(2);
  });

  test("in the phone layout, comparing keeps the request over the two pieces and the decision in the dock", async () => {
    const real = window.matchMedia;
    window.matchMedia = (query) => {
      const result = real.call(window, query);
      return query === "(max-width: 767px)" ? Object.defineProperty(result, "matches", { value: true }) : result;
    };
    try {
      const { view } = await open(adjusted());
      expect(view.container.querySelector(".cp-stage .cp-compare")?.textContent).toContain("Abrimos às 8h.");
      expect(view.container.querySelectorAll(".cp-stage .cp-pair__frame")).toHaveLength(2);
      expect(view.container.querySelector(".cp-dock")?.textContent).toMatch(/(Aprovar|Approve) V2/);
    } finally {
      window.matchMedia = real;
    }
  });

  test("a video request shows both cuts at the requested second without playing either", async () => {
    const a = adjusted();
    const versions = a.versions.map((v) => ({
      ...v,
      media: [{ id: `movie-${v?.version}`, kind: "video", name: "motion.mp4" }],
    }));
    const { view } = await open({
      ...a,
      type: "reel",
      versions,
      marks: [{ ...a.marks[0], page: null, x: null, y: null, atSeconds: 8 }],
    });
    const videos = view.container.querySelectorAll(".cp-pair video");
    expect(videos).toHaveLength(2);
    for (const video of videos) {
      Object.defineProperty(video, "duration", { value: 12 });
      fireEvent.loadedMetadata(video);
      expect((video as HTMLVideoElement).currentTime).toBe(8);
      expect(video.hasAttribute("autoplay")).toBe(false);
    }
  });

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
