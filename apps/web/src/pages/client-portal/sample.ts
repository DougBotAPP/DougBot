import type { ClientPortalData, ClientPost, HistoryEntry, PortalActions, PortalFiles, PostMark } from "./types";

/**
 * The development gallery's sample of a client's page (`/dev/portal-cliente`): a café's posts in every state, read
 * from `public/dev-portal/posts.json` (a local folder of pictures, never shipped) and shaped as `/p/api/<token>`
 * answers. Its actions change the sample in memory, so every button can be tried.
 */

const WAVE = [0.2, 0.3, 0.5, 0.4, 0.6, 0.8, 0.5, 0.3, 0.6, 0.9, 0.7, 0.4, 0.3, 0.5, 0.7, 0.9, 0.6, 0.4, 0.5, 0.8];

interface SamplePost {
  id: string;
  title: string;
  type: ClientPost["type"];
  status: ClientPost["status"];
  caption: string;
  version: number;
  versions: { version: number; at: string; note: string | null; media: { id: string; url: string }[] }[];
  scheduledFor: string | null;
  publishedAt: string | null;
  postUrl: string | null;
  updatedAt: string;
}

const history = (post: ClientPost): HistoryEntry[] => {
  const out: HistoryEntry[] = [
    { id: `${post.id}-h1`, kind: "sent", at: post.versions[0]?.at ?? post.updatedAt, version: 1, by: null, text: null },
  ];
  if (post.status !== "sent") {
    out.push({
      id: `${post.id}-h2`,
      kind: "seen",
      at: post.versions[0]?.at ?? post.updatedAt,
      version: 1,
      by: "Marina",
      text: null,
    });
  }
  for (const v of post.versions.slice(1)) {
    out.push({
      id: `${post.id}-r${v.version}`,
      kind: "adjust_requested",
      at: v.at,
      version: v.version - 1,
      by: "Marina",
      text: null,
    });
    out.push({
      id: `${post.id}-v${v.version}`,
      kind: "new_version",
      at: v.at,
      version: v.version,
      by: null,
      text: v.note,
    });
  }
  if (["approved", "scheduled", "published"].includes(post.status)) {
    out.push({
      id: `${post.id}-ok`,
      kind: "approved",
      at: post.updatedAt,
      version: post.version,
      by: "Marina",
      text: null,
    });
  }
  if (post.status === "published" && post.publishedAt) {
    out.push({
      id: `${post.id}-pb`,
      kind: "published",
      at: post.publishedAt,
      version: post.version,
      by: null,
      text: null,
    });
  }
  return out.reverse();
};

const mark = (m: Partial<PostMark> & { id: string }): PostMark => ({
  version: 1,
  page: null,
  x: null,
  y: null,
  atSeconds: null,
  text: "",
  voice: null,
  attachments: [],
  links: [],
  sentAt: null,
  at: "2026-12-01T20:40:00-03:00",
  by: "client",
  ...m,
});

export async function loadSample(): Promise<{ data: ClientPortalData; urls: Map<string, string> }> {
  const raw = (await (await fetch("/dev-portal/posts.json")).json()) as SamplePost[];
  const urls = new Map<string, string>();
  const posts: ClientPost[] = raw.map((p) => {
    const post: ClientPost = {
      ...p,
      versions: p.versions.map((v) => ({
        version: v.version,
        at: v.at,
        note: v.note,
        cover: null,
        media: v.media.map((m) => {
          urls.set(m.id, m.url);
          return { id: m.id, kind: "image" as const, name: m.url.split("/").pop() ?? "" };
        }),
      })),
      marks: [],
      history: [],
      can: { mark: false, approve: false },
    };
    if (post.id === "car-d031e1") {
      post.status = "adjusted";
      post.updatedAt = "2026-12-01T18:30:00-03:00";
      post.marks = [
        mark({
          id: "m1",
          page: 1,
          x: 0.34,
          y: 0.3,
          text: "O título pode ser maior e com a nossa fonte.",
          sentAt: "2026-11-28T10:12:00-03:00",
        }),
        mark({
          id: "m2",
          page: 3,
          x: 0.62,
          y: 0.7,
          text: "Trocar essa foto por uma da prensa francesa.",
          sentAt: "2026-11-28T10:12:00-03:00",
        }),
      ];
    }
    if (post.id === "car-00ba7b") {
      post.marks = [
        mark({ id: "d1", page: 1, x: 0.3, y: 0.28, text: "Deixa o título em duas linhas só." }),
        mark({
          id: "d2",
          page: 1,
          x: 0.66,
          y: 0.74,
          text: "Acho que essa xícara pode ser a branca, a da loja nova, e com o pires.",
          voice: { seconds: 9, wave: WAVE, transcription: "done" },
        }),
      ];
    }
    if (post.id === "reel-3aae7a") {
      urls.set("rv", "/dev-portal/reel.mp4");
      urls.set("rv-cover", "/dev-portal/reel-capa.jpg");
      post.versions = [
        {
          version: 1,
          at: "2026-11-30T11:00:00-03:00",
          note: null,
          cover: "rv-cover",
          media: [{ id: "rv", kind: "video", name: "reel.mp4" }],
        },
      ];
      post.marks = [
        mark({ id: "r1", atSeconds: 4.2, text: "Corta esse começo, entra direto no grão." }),
        mark({
          id: "r2",
          atSeconds: 9.6,
          text: "A música aqui está alta demais, abaixa um pouco quando ele fala.",
          voice: { seconds: 6, wave: [...WAVE].reverse(), transcription: "done" },
        }),
      ];
    }
    if (post.id === "reel-263c4a") post.status = "sent";
    const open = ["sent", "seen", "adjusted", "adjust_requested", "adjusting"].includes(post.status);
    post.can = { mark: open, approve: open };
    post.history = history(post);
    return post;
  });
  return {
    urls,
    data: {
      team: { name: "Estúdio Farol" },
      client: { name: "Café Aurora", handle: "cafeaurora", logo: false },
      posts,
      notices: [
        {
          id: "n1",
          kind: "new_version",
          postId: "car-d031e1",
          version: 2,
          at: "2026-12-01T18:30:00-03:00",
          read: false,
        },
        { id: "n2", kind: "new_post", postId: "reel-263c4a", version: 1, at: "2026-12-01T16:05:00-03:00", read: false },
        {
          id: "n3",
          kind: "request_received",
          postId: "post-115aa5",
          version: 1,
          at: "2026-12-01T11:20:00-03:00",
          read: true,
        },
        { id: "n4", kind: "published", postId: "car-5ebce4", version: 1, at: "2026-11-30T12:00:00-03:00", read: true },
        { id: "n5", kind: "new_post", postId: "car-577275", version: 1, at: "2026-11-27T12:15:00-03:00", read: true },
      ],
    },
  };
}

export const sampleFiles = (urls: Map<string, string>): PortalFiles => ({
  media: (id) => urls.get(id) ?? "",
  mark: () => "",
  download: () => "#",
  logo: null,
});

/** The sample's actions: what the link's page sends, done on the sample in memory. */
export function sampleActions(get: () => ClientPortalData, set: (data: ClientPortalData) => void): PortalActions {
  const change = (postId: string, fn: (post: ClientPost) => ClientPost) =>
    set({ ...get(), posts: get().posts.map((p) => (p.id === postId ? fn(p) : p)) });
  const at = () => new Date().toISOString();
  return {
    open: async () => {},
    mark: async (postId, input) =>
      change(postId, (p) => ({
        ...p,
        marks: [
          ...p.marks,
          mark({
            id: `m${Date.now()}`,
            version: input.version,
            page: input.page ?? null,
            x: input.x ?? null,
            y: input.y ?? null,
            atSeconds: input.atSeconds ?? null,
            text: input.text,
            voice: input.voice ? { seconds: input.voice.seconds, wave: input.voice.wave, transcription: "done" } : null,
            at: at(),
          }),
        ],
      })),
    unmark: async (noteId) =>
      set({ ...get(), posts: get().posts.map((p) => ({ ...p, marks: p.marks.filter((m) => m.id !== noteId) })) }),
    send: async (postId) =>
      change(postId, (p) => ({
        ...p,
        status: p.status === "adjusting" ? "adjusting" : "adjust_requested",
        marks: p.marks.map((m) => (m.sentAt ? m : { ...m, sentAt: at() })),
      })),
    request: async (postId, input) =>
      change(postId, (p) => ({
        ...p,
        status: "adjust_requested",
        marks: [
          ...p.marks,
          mark({
            id: `g${Date.now()}`,
            version: input.version,
            text: input.text,
            links: input.links,
            sentAt: at(),
            at: at(),
          }),
        ],
      })),
    approve: async (postId) =>
      change(postId, (p) => ({ ...p, status: "approved", can: { mark: false, approve: false } })),
    readNotices: async (ids) =>
      set({
        ...get(),
        notices: get().notices.map((n) => (ids === "all" || ids.includes(n.id) ? { ...n, read: true } : n)),
      }),
  };
}
