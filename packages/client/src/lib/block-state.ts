import type { BlockState } from "../api/types";

/** The newer of two states of one block: a reply and a socket event can cross. */
export const newerBlockState = (old: BlockState | undefined, next: BlockState) =>
  !old || next.rev >= old.rev ? next : old;
