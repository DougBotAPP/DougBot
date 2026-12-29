import { createServerText } from "./server-text";
import { loadRawLocale } from "./sync";

export const serverText = createServerText(loadRawLocale, "raw");
