/**
 * Runs inside the tab (`chrome.scripting.executeScript`), so it uses nothing from outside itself: the page's address
 * and title, what the person selected, and its readable text (the article or main part when the page marks one,
 * else the body), with blank runs folded. The panel cuts and checks it again (`cleanRead`).
 */
export function readPage(maxText: number): { url: string; title: string; selection: string; text: string } {
  const selection = String(window.getSelection?.() ?? "").trim();
  let raw: string | null = null;
  for (const q of ["article", "main", "[role=main]"]) {
    const el = document.querySelector<HTMLElement>(q);
    if (!el) continue;
    const candidate = el.innerText;
    if (candidate.trim().length > 200) {
      raw = candidate;
      break;
    }
  }
  const text = (raw ?? document.body?.innerText ?? "")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim()
    .slice(0, maxText)
    .replace(/[\uD800-\uDBFF]$/, "");
  return { url: location.href, title: document.title, selection, text };
}
