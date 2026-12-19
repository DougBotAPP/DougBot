/** Explicit invitations and server switches keep their destination. Only a fresh iPhone on Cloud starts with Google. */
export function firstSignInStep(opened: {
  start: "in" | "up";
  email?: string;
  invitation: boolean;
  viaEmail: boolean;
  googleFirst?: boolean;
  /** An answer was just chosen and the phone moved to its server (`leavingServer`): its e-mail, never the question again. */
  moved?: boolean;
}): "google" | "where" | "email" {
  if (opened.start === "up" || opened.invitation || opened.viaEmail || opened.moved) return "email";
  return opened.email ? "email" : opened.googleFirst ? "google" : "where";
}

/** Leave sign-ins with a destination and people adding an account on their usual path. */
export function offersDougDemo(
  opening: ReturnType<typeof firstSignInStep>,
  current: string | null,
  choosingServer: boolean,
  returnTo: string | null,
) {
  return opening !== "email" && !current && !choosingServer && !returnTo;
}

/**
 * The server an answer was chosen from, until the sign-in mounts again. A change of server remounts every screen under the
 * app's providers (one query cache per server), so the sign-in can't carry its step over the change itself.
 */
let leftFrom: string | null = null;

/** An answer was chosen on `from` (DougBot Cloud, the QR code, an address): if the server changes, the e-mail is next. */
export function leavingServer(from: string) {
  leftFrom = from;
}

/** Read once as the sign-in mounts: whether the phone moved off the server an answer was chosen on. Forgotten either way. */
export function movedServer(now: string): boolean {
  const moved = leftFrom !== null && leftFrom !== now;
  leftFrom = null;
  return moved;
}
