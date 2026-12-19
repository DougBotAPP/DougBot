/** The installer speaks Portuguese and English. Keep the public address notice next to this command. */
export const vpsCommand = (locale: string) =>
  `curl -fsSL https://dougbot.app/install/vps${locale === "pt-BR" ? "" : "/en"} | sh`;
