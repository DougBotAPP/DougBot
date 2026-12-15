import "@tanstack/react-router";

/** Keep the request out of the URL. The form takes it once with the Drive reference. */
declare module "@tanstack/react-router" {
  interface HistoryState {
    mediaEdit?: string;
  }
}

export const PROMPT_MAX = 4000;
