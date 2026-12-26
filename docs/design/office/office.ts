import { type Agent, eta, type Station, type Status, snapshot, team, time } from "./model";
import { preview } from "./screens";

const root = document.querySelector<HTMLElement>("#office") ?? document.body;
if (location.protocol === "file:") root.classList.add("standalone");
const labels = { all: "Todos", running: "Em execução", waiting: "Em espera", free: "Livres" };
type Filter = keyof typeof labels;
let filter: Filter = "all";
let selection: Agent | null = null;
let list = false;
let expanded = false;
let technical = false;
let paused = false;
let approval: number | null = null;
let seconds = 0;
const wide = matchMedia("(min-width: 1140px)");
const icon = (id: string) => `<svg class="icon" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const button = (action: string, glyph: string, label: string, pressed?: boolean) =>
  `<button data-action="${action}" aria-label="${label}" title="${label}" ${pressed === undefined ? "" : `aria-pressed="${pressed}"`}>${icon(glyph)}</button>`;
const avatar = (s: Station) => `<span aria-hidden="true" class="face ${s.id}"></span>`;
const badge = (status: Status) =>
  `<span class="badge ${status}">${icon({ running: "stageProgress", waiting: "waiting", free: "check" }[status])}${{ running: "Executando", waiting: "Em espera", free: "Livre" }[status]}</span>`;
const summary = (s: Station) => (s.status === "free" ? `Última tarefa · ${s.task}` : s.current[1]);
const timing = (s: Station) => `<span class="timing">${icon("clock")}Há ${time(s.since)}</span>`;

function tile(s: Station, selected: boolean) {
  const full = !list && s.status === "running" && s.id !== "kiara";
  const name = `<span class="identity">${avatar(s)}<span class="who"><b>${s.name}</b><span class="role">${s.role}</span></span></span>`;
  return `<button class="desk ${full ? "tile" : "row"}" data-action="agent-${s.id}" aria-pressed="${selected}">
    <span class="head">${name}${badge(s.status)}</span>
    ${full ? `<span class="screen">${preview(s, "card")}<span class="look">${icon("eye")}Ver tela</span></span>` : ""}
    <span class="work">${s.status !== "free" ? `<strong>${s.task}</strong>` : ""}<span>${summary(s)}</span></span>
    <span class="foot">${timing(s)}
    ${s.status === "running" ? `<span class="estimate">${s.duration - s.elapsed < 90 ? "Falta" : "Faltam"} <b>${eta(s)}</b></span>` : s.status === "waiting" ? '<b class="review">Revisar envio</b>' : ""}
    ${icon("chevronRight")}</span>
  </button>`;
}

function email(s: Station) {
  return `<div class="email">
    <strong>${icon("mail")} Fatura de dezembro</strong>
    <div>Para Aurora &lt;financeiro@aurora.example&gt;</div>
    <p>Olá, Ana! Segue a fatura de R$ 2.850,00, com vencimento em 30 de dezembro.</p>
    <span>${icon("attach")} Fatura Aurora.pdf</span>
  </div>
  ${
    s.status === "waiting"
      ? `<button class="approve" data-action="approve">${icon("approve")} Simular aprovação</button>
    <p class="hint">A simulação não envia e-mails.</p>`
      : ""
  }`;
}

function history(s: Station) {
  return `<div class="tabs">
    <button data-action="steps" aria-pressed="${!technical}">${icon("layers")}Etapas</button>
    <button data-action="details" aria-pressed="${technical}">${icon("code")}Execução</button>
    </div>
    <ol class="log">${[...s.steps]
      .reverse()
      .map(([start, title, detail], i) => {
        const now = i === 0 && s.status !== "free";
        const stamp =
          Math.floor(start / 60)
            .toString()
            .padStart(2, "0") +
          ":" +
          String(start % 60).padStart(2, "0");
        return `<li class="${now ? s.status : ""}">
        ${icon(now ? (s.status === "running" ? "stageProgress" : "waiting") : "check")}
        <span>${technical ? `<code>${detail}</code>` : title}</span>
        <time>${now ? "Agora" : `+${stamp}`}</time>
      </li>`;
      })
      .join("")}</ol>`;
}

function inspector(s: Station, count: number, docked: boolean) {
  const active = s.status === "running";
  const hasScreen = active && s.id !== "kiara";
  return `<section class="inspector" aria-label="Atividade de ${s.name}">
    <div class="nav">
    ${docked ? "<b>Atividade do agente</b>" : `<button data-action="back">${icon("chevronLeft")}Escritório</button>`}
    <div class="buttons">
    ${count > 1 ? button("prev", "chevronLeft", "Agente anterior") + button("next", "chevronRight", "Próximo agente") : ""}
    ${docked ? button("back", "close", "Fechar atividade") : ""}</div></div>
    <div class="head"><span class="identity">${avatar(s)}<span class="who"><b>${s.name}</b><span>${s.role}</span></span></span>${badge(s.status)}</div>
    <div class="work">${active ? "" : s.status === "free" ? "Última tarefa" : ""}<strong>${s.task}</strong>
      ${active ? "" : s.status === "free" ? "Sem tarefa em execução" : s.current[1]}</div>
    <div class="facts">
      <span>${s.status === "free" ? "Livre há" : active ? "Tempo em execução" : "Em espera há"}<b>${time(s.since)}</b></span>
      <span>${active ? "Tempo restante estimado" : s.status === "free" ? "Duração da última tarefa" : "Previsão de término"}<b>${active ? eta(s) : s.status === "free" ? time(s.duration) : "Depende de você"}</b></span>
    </div>
    ${
      hasScreen
        ? `<div class="screenHeader">${icon("computer")}${s.app}
    ${button("expand", expanded ? "shrink" : "expand", expanded ? "Reduzir tela" : "Ampliar tela")}</div>
    <div class="${expanded ? "zoom" : "normal"}"><button class="screen" data-action="zoom" aria-label="${expanded ? "Reduzir" : "Ampliar"} tela de ${s.name}">${preview(s, "detail")}</button></div>`
        : s.id === "kiara" && s.status !== "free"
          ? email(s)
          : ""
    }
    ${history(s)}
  </section>`;
}
const order = { running: 0, waiting: 1, free: 2 };
const stations = () =>
  team.map((desk) => snapshot(desk, seconds, approval)).sort((a, b) => order[a.status] - order[b.status]);
const matches = (s: Station) => filter === "all" || s.status === filter;
const isDocked = () => wide.matches && !expanded;
let closed = false;
let signature = "";
function render(focus?: string) {
  const items = stations();
  const shown = items.filter(matches);
  if (expanded && !shown.some((s) => s.id === selection && s.status === "running")) expanded = false;
  const docked = isDocked();
  const selected = shown.find((s) => s.id === selection) ?? (docked && !closed ? shown[0] : undefined);
  selection = selected?.id ?? null;
  if (!selected) expanded = false;
  const detailOnly = selected && !docked;
  const old = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.action : undefined;
  const filters = (Object.keys(labels) as Filter[])
    .map(
      (k) =>
        `<button data-action="filter-${k}" aria-pressed="${filter === k}">${labels[k]}<span>${k === "all" ? items.length : items.filter((i) => i.status === k).length}</span></button>`,
    )
    .join("");
  const heading = `<header>
    <h1><span class="brand"></span>Escritório</h1>
    <div class="buttons">
      <button class="simulation" data-action="pause" aria-label="${paused ? "Continuar" : "Pausar"} simulação">
        ${icon(paused ? "play" : "pause")}${paused ? "Pausada" : "Simulação"}</button>
      <button data-action="skip" aria-label="Avançar um minuto">+1 min</button>
      ${button("reset", "replay", "Reiniciar simulação")}
    </div>
    </header>`;
  const toolbar = `<div class="toolbar"><div class="filters">${filters}</div>
    <div class="modes">${button("grid", "grid", "Ver telas", !list)}${button("list", "list", "Ver lista", list)}</div></div>`;
  const output = `${heading}<div class="panes ${selected && docked ? "split" : ""} ${detailOnly ? "single" : ""}">
    ${
      detailOnly
        ? ""
        : `<section class="overview" aria-label="Agentes">${toolbar}
    <div class="desks ${list ? "compact" : ""}">${
      shown.map((s) => tile(s, s.id === selection)).join("") ||
      '<div class="empty">Nenhum agente neste estado.<button data-action="showAll">Mostrar todos</button></div>'
    }</div></section>`
    }
    ${selected ? inspector(selected, shown.length, docked) : ""}
    </div>`;
  if (output === signature) return;
  signature = output;
  const zoomLeft = root.querySelector(".zoom")?.scrollLeft ?? 0;
  root.classList.toggle("enter", focus === "back");
  root.innerHTML = output;
  const zoom = root.querySelector(".zoom");
  if (zoom) zoom.scrollLeft = zoomLeft;
  root.classList.toggle("paused", paused);
  const target = focus ?? old;
  if (target) root.querySelector<HTMLElement>(`[data-action="${target}"]`)?.focus({ preventScroll: true });
}

function act(action: string) {
  const was = selection;
  let focus: string | undefined;
  const current = stations().filter(matches);
  if (action.startsWith("filter-") || action === "showAll") {
    filter = action === "showAll" ? "all" : (action.slice(7) as Filter);
    selection = null;
    closed = true;
    focus = `filter-${filter}`;
  }
  if (action === "grid" || action === "list") list = action === "list";
  if (action === "pause") paused = !paused;
  if (action === "skip") seconds += 60;
  if (action === "reset") {
    seconds = 0;
    approval = null;
    filter = "all";
    paused = false;
    selection = null;
    closed = false;
    technical = false;
    expanded = false;
  }
  if (action.startsWith("agent-")) {
    selection = action.slice(6) as Agent;
    technical = false;
    closed = false;
    if (!isDocked()) focus = "back";
  }
  if (action === "prev" || action === "next") {
    const index = current.findIndex((s) => s.id === selection);
    selection = current[(index + current.length + (action === "next" ? 1 : -1)) % current.length]?.id ?? null;
    expanded = false;
  }
  if (action === "back") {
    focus = `agent-${selection}`;
    closed = true;
    expanded = false;
    selection = null;
  }
  if (action === "expand" || action === "zoom") {
    expanded = !expanded;
    focus = "expand";
  }
  if (action === "steps" || action === "details") technical = action === "details";
  if (action === "approve" && selection === "kiara" && approval === null) {
    approval = seconds;
    filter = "all";
    focus = "steps";
  }
  render(focus);
  if (action === "back" || (!isDocked() && was !== selection) || action === "expand" || action === "zoom") {
    if (action === "back") root.querySelector(`[data-action="agent-${was}"]`)?.scrollIntoView({ block: "nearest" });
    else root.scrollIntoView({ block: "start" });
  }
}
root.addEventListener("click", (event) => {
  const action = (event.target as Element).closest("button")?.dataset.action;
  if (action) act(action);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && selection) act(expanded ? "expand" : "back");
});
wide.addEventListener("change", () => render());
render();
setInterval(() => {
  if (paused || document.hidden) return;
  seconds++;
  render();
}, 1000);
