import type { LocaleStrings } from "../plurals";

type ActionSlotLocale = LocaleStrings & {
  approvals: { review: { grants: string } };
  approval: { always: { noteRoutine: string } };
};

declare const strings: ActionSlotLocale;
export default strings;
