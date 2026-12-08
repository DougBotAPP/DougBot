import { router } from "@/ui/navigation";

/**
 * Opens Mídia's form; `prefill` starts it from a generation's choices ("Usar este prompt", the viewer's Variar) or with a
 * Drive picture as its reference (`ref`, the viewer's Editar and Virar vídeo).
 */
export const openNewMedia = (prefill?: { kind: string; model?: string; prompt?: string; ref?: string }) =>
  prefill
    ? router.push({
        pathname: "/media/new",
        params: Object.fromEntries(Object.entries(prefill).filter(([, v]) => v !== undefined)),
      })
    : router.push("/media/new");

/** Opens one generation's screen. */
export const openGeneration = (id: string) => router.push(`/media/${id}`);
