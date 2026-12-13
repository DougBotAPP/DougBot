import type { Agent } from "./api";
import { icon } from "./icons";
import { renderMarkdown } from "./markdown";
import { el, t } from "./setup";

export function chatView() {
  const list = el("div", { className: "chat", role: "log", ariaLive: "polite" });
  const label = t("panelLatest");
  const latest = el("button", { type: "button", className: "latest", hidden: true }, icon("latest", 16), label);
  const view = el("div", { className: "conversation" }, list, latest);
  let height = list.clientHeight;
  const scrollDown = (force = false) => {
    if (force) latest.hidden = true;
    if (latest.hidden) list.scrollTop = list.scrollHeight;
  };
  latest.onclick = () => scrollDown(true);
  const checkPosition = () => {
    latest.hidden = list.scrollHeight - list.scrollTop - list.clientHeight <= 32;
  };
  list.onscroll = () => {
    if (height === list.clientHeight) checkPosition();
  };
  const resize = new ResizeObserver(() => {
    height = list.clientHeight;
    scrollDown();
    checkPosition();
  });
  resize.observe(list);
  return { view, list, scrollDown, disconnect: () => resize.disconnect() };
}

export function outgoing(text: string, files?: HTMLElement | null, voice = false) {
  const node = el("div", { className: "msg msg--me" });
  if (text) {
    const words = el("span", { className: "msg__text" }, text);
    if (voice) {
      node.classList.add("msg--voice");
      words.prepend(icon("mic", 14));
    }
    node.append(words);
  }
  if (files) node.append(files);
  return node;
}

export function agentReply(sender: Agent, avatar: () => HTMLElement, previous: Element | null, at?: string) {
  const node = el("article", { className: "msg msg--agent" });
  node.dataset.sender = sender.id;
  let prior = previous;
  while (prior?.classList.contains("trail")) prior = prior.previousElementSibling;
  if (prior?.getAttribute("data-sender") === sender.id) {
    node.classList.add("msg--more");
    node.ariaLabel = sender.name;
  } else {
    const name = el("span", { className: "msg__name", title: sender.role ?? "" }, sender.name);
    const head = el("div", { className: "msg__head" }, avatar(), name);
    const date = at ? new Date(at) : new Date();
    if (!Number.isNaN(date.getTime())) {
      const lang = document.documentElement.lang || undefined;
      const time = date.toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit" });
      head.append(
        el("time", { className: "msg__time", dateTime: date.toISOString(), title: date.toLocaleString(lang) }, time),
      );
    }
    node.append(head);
  }
  const body = el("div", { className: "msg__body" });
  node.append(body);
  return { node, body };
}

export function setReply(body: HTMLElement, text: string, files?: HTMLElement | null) {
  body.replaceChildren(renderMarkdown(text));
  if (files) body.append(files);
  return body.hasChildNodes();
}
