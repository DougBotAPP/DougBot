/** Why a command stops: its code (`--json`), its words, and what to do about it. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly fix?: string,
    /** 1 for a refusal or a failure, 2 for a command written wrong, 3 with no sign-in. */
    readonly exit: 1 | 2 | 3 = 1,
  ) {
    super(message);
  }
}
