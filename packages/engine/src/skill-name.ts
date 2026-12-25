import { normalOf } from "./search-normalization";

/**
 * A skill's name as the words it says: with accents or capitals, another separator, its folder or plugin in front, or
 * as its file ("Portal Copy", "portal_copy", "skills/portal-copy/SKILL.md"), it is the same skill.
 */
export const skillWords = (name: string) =>
  normalOf(name.trim())
    .replace(/[/\\]*skill\.md$/, "")
    .replace(/\.md$/, "")
    .replace(/^.*[:/\\]/s, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");
