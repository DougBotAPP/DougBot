import { redactCredentials, scrubSignIns } from "../tool-detail";
import { neutralizeUntrusted } from "../untrusted";

export function cleanText(text: string, untrusted: boolean): string {
  const scrubbed = scrubSignIns(redactCredentials(text), "••••").text;
  return untrusted ? neutralizeUntrusted(scrubbed) : scrubbed;
}
