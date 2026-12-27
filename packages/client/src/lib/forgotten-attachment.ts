/**
 * A message that speaks of a file it doesn't carry ("faz uma legenda pra essa foto", "segue em anexo", "see the
 * attached PDF"): before it goes, the apps offer the file (the phone's latest photo where the person already allowed
 * the gallery, a pick on the web, something earlier from the conversation) or to send it anyway. Words only: no model
 * is asked, nothing leaves the device.
 */

export type ForgottenKind = "photo" | "video" | "document" | "file";

/** Lower case without accents, so "vídeo" and "video" read the same. */
const plain = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const PHOTO =
  "foto|fotos|imagem|imagens|print|prints|captura|figura|selfie|photo|photos|picture|pic|image|screenshot|imagen|imagenes";
const VIDEO = "video|videos|clipe|clip|reels?";
const DOC =
  "pdf|documento|documentos|doc|planilha|arquivo|arquivos|anexo|apresentacao|contrato|file|files|document|spreadsheet|attachment|archivo|documento|hoja";

/** "essa foto", "nesta imagem", "this screenshot", "esta foto", "the attached file". */
const POINTED = new RegExp(
  `\\b(?:ess[ae]s?|est[ae]s?|ness[ae]s?|nest[ae]s?|dess[ae]s?|dest[ae]s?|nel[ae]|this|these|the attached|attached|esa|ese|esta|este|estas|estos)\\s+(?:(?:nova|novo|ultima|ultimo|new|last|little)\\s+)?(${PHOTO}|${VIDEO}|${DOC})\\b`,
);
/** "segue em anexo", "anexei", "vai anexo", "see attached", "i attached", "adjunto". */
const ENCLOSED =
  /\b(?:segue(?:m)?\s+(?:em\s+)?anexo|em\s+anexo|anexei|anexo\s+(?:abaixo|aqui|segue)|vai\s+(?:em\s+)?anexo|see\s+(?:the\s+)?attached|i(?:'ve| have)?\s+attached|attached\s+(?:is|are|you(?:'ll)?\s+find)|please\s+find\s+attached|te\s+adjunto|adjunto\s+(?:el|la|los|las)|va\s+adjunto)\b/;
/** "a foto abaixo", "o pdf a seguir", "the photo below". */
const BELOW = new RegExp(
  `\\b(?:a|o|as|os|the|la|el)\\s+(${PHOTO}|${VIDEO}|${DOC})\\s+(?:abaixo|a seguir|que (?:estou|to|tô) mandando|que (?:vou|vo) mandar|below|here|que te mando|adjunt[ao])\\b`,
);
/** About something already in the conversation, not a file this message forgot ("a foto que você mandou"). */
const ALREADY_THERE =
  /\b(?:voce|vc|tu|ele|ela|you|usted|o doug|the agent)\b[^.?!\n]{0,24}\b(?:mandou|enviou|gerou|criou|fez|postou|sent|made|generated|created|shared|envio|genero|creo|hizo)\b/;

const PHOTO_WORDS = new Set([
  "foto",
  "fotos",
  "imagem",
  "imagens",
  "print",
  "prints",
  "captura",
  "figura",
  "selfie",
  "photo",
  "photos",
  "picture",
  "pic",
  "image",
  "screenshot",
  "imagen",
  "imagenes",
]);
const VIDEO_WORDS = new Set(["video", "videos", "clipe", "clip", "reel", "reels"]);
const FILE_WORDS = new Set(["anexo", "attachment", "file", "files", "arquivo", "arquivos", "archivo"]);
const HAS_URL = /https?:\/\/|www\./i;

function kindOf(word: string): ForgottenKind {
  if (PHOTO_WORDS.has(word)) return "photo";
  if (VIDEO_WORDS.has(word)) return "video";
  if (FILE_WORDS.has(word)) return "file";
  return "document";
}

/** A file that came into the conversation this recently is what "essa foto" most likely means: no question. */
export const FORGOTTEN_RECENT_FILE_MS = 10 * 60_000;

/**
 * The file this message speaks of and doesn't carry, or null. Only for a message with nothing attached (`attached`).
 * A link in the message may be the thing it speaks of, and so may a file the conversation got a moment ago
 * (`lastFileAgoMs`): no question then.
 */
export function forgottenAttachment(
  text: string,
  { attached = false, lastFileAgoMs }: { attached?: boolean; lastFileAgoMs?: number | null } = {},
): ForgottenKind | null {
  if (attached) return null;
  if (lastFileAgoMs != null && lastFileAgoMs >= 0 && lastFileAgoMs < FORGOTTEN_RECENT_FILE_MS) return null;
  if (!text.trim() || HAS_URL.test(text)) return null;
  const words = plain(text);
  if (ALREADY_THERE.test(words)) return null;
  const pointed = POINTED.exec(words) ?? BELOW.exec(words);
  if (pointed?.[1]) return kindOf(pointed[1]);
  if (ENCLOSED.test(words)) return "file";
  return null;
}
