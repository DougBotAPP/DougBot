/**
 * Where Entrar opens: "Onde fica o seu DougBot?" every time, its two doors as large as each other, one's own server
 * and DougBot Cloud (docs/adr/doug-0060-animations.md, addendum 2026-12-06), so an e-mail or a Google account is never
 * tried on a server nobody chose ("the sign-in didn't finish" on the Cloud, where only the invited have an account).
 * The e-mail first when something already says it is the way: creating an account, an e-mail that came along (an
 * invitation's "Já tem conta?"), an invitation waiting, or `via=email` (a code was just read, or its sign-in was
 * refused).
 */
export function firstSignInStep(opened: {
  start: "in" | "up";
  email?: string;
  invitation: boolean;
  viaEmail: boolean;
  /** A door was just chosen and the phone moved to its server (`leavingServer`): its e-mail, never the doors again. */
  moved?: boolean;
}): "where" | "email" {
  if (opened.start === "up" || opened.invitation || opened.viaEmail || opened.moved) return "email";
  return opened.email ? "email" : "where";
}

/**
 * The server a door was chosen from, until the sign-in mounts again. A change of server remounts every screen under the
 * app's providers (one query cache per server), so the sign-in can't carry its step over the change itself.
 */
let leftFrom: string | null = null;

/** A door was chosen on `from` (DougBot Cloud, the QR code, an address): if the server changes, the e-mail is next. */
export function leavingServer(from: string) {
  leftFrom = from;
}

/** Read once as the sign-in mounts: whether the phone moved off the server a door was chosen on. Forgotten either way. */
export function movedServer(now: string): boolean {
  const moved = leftFrom !== null && leftFrom !== now;
  leftFrom = null;
  return moved;
}
