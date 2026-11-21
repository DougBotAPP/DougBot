// Every screen the harness photographs (harness/README.md), by name: its path in the app, the mockup it is measured
// against (the mockups' `phone.html?s=<mock>`), or, for a screen with no mockup, the mocked screen of the same kind
// (`like`), and what to do before the photo (`step`): open the working line's steps, type in the search in place.

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Steps run in the page before the photo; each resolves to a word the shot prints. */
export const STEPS = {
  // The working line's "ver" opens the steps sheet (the `passos` mockup): a finger's down and up on it, as a press.
  ver: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const v=[...document.querySelectorAll("div,span")].find(e=>e.children.length===0&&e.textContent.trim()==="ver");if(v){const r=v.getBoundingClientRect();const o={bubbles:true,cancelable:true,composed:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])v.dispatchEvent(new T(n,o));await w(80);for(const [T,n] of [[PointerEvent,"pointerup"],[MouseEvent,"mouseup"],[MouseEvent,"click"]])v.dispatchEvent(new T(n,{...o,buttons:0}));await w(1600);return document.body.innerText.includes("Agora")?"steps open":"pressed"}await w(300)}return "no ver"})()`,
  // Procurar in place, with words typed (the owner's search in place).
  search: (words) =>
    `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));const i=[...document.querySelectorAll("input")].find(x=>x.placeholder==="Procurar");if(!i)return "no field";i.focus();await w(700);if(${JSON.stringify(words)}){const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;set.call(i,${JSON.stringify(words)});i.dispatchEvent(new Event("input",{bubbles:true}))}await w(1800);return "search"})()`,
};

export const SCREENS = [
  // The mocked screens (the mockups' phone.html, both themes).
  { name: "lista", path: "/", mock: "lista" },
  { name: "wslista", path: "/", mock: "wslista" },
  { name: "chat", path: `/chat/${id(101)}`, mock: "chat" },
  { name: "grupo", path: `/chat/${id(201)}`, mock: "grupo" },
  { name: "passos", path: `/chat/${id(101)}`, mock: "passos", step: "ver" },
  { name: "dec", path: "/activity", mock: "dec" },
  { name: "portal", path: "/portal", mock: "portal" },
  { name: "rev", path: "/reviews", mock: "rev" },
  { name: "ferr", path: "/tools", mock: "ferr" },
  { name: "agente", path: "/agent/a-rosa", mock: "agente" },
  { name: "conta", path: "/settings-sheet", mock: "conta" },
  { name: "wssheet", path: "/workspaces-sheet", mock: "wssheet" },
  { name: "crono", path: "/portal/client/cafe-aurora", mock: "crono" },
  { name: "cardedit", path: "/portal/card/pc-1?client=cafe-aurora", mock: "cardedit" },
  // The owner's additions with no mockup of their own, measured against the screen they live on.
  { name: "busca", path: "/", like: "lista", step: "search", words: "ro" },
  { name: "busca-aberta", path: "/", like: "lista", step: "search", words: "" },
  { name: "computador", path: "/computer/a-junin", like: "agente" },
  // Every other screen (the sweep): measured against the mocked screen of its kind.
  { name: "voce", path: "/you", like: "conta" },
  { name: "sua-conta", path: "/me", like: "conta" },
  { name: "notificacoes", path: "/me/notifications", like: "conta" },
  { name: "aparencia", path: "/me/appearance", like: "conta" },
  { name: "empresa", path: "/settings/general", like: "conta" },
  { name: "ajustes", path: "/settings", like: "conta" },
  { name: "cofre", path: "/settings/vault", like: "ferr" },
  { name: "convites", path: "/settings/invites", like: "conta" },
  { name: "membros", path: "/me/members", like: "lista" },
  { name: "apps", path: "/settings/apps", like: "agente" },
  { name: "uso", path: "/usage", like: "conta" },
  { name: "memoria", path: "/memory", like: "lista" },
  { name: "wiki", path: "/wiki", like: "lista" },
  { name: "tarefas", path: "/issues", like: "dec" },
  { name: "paineis", path: "/dashboards", like: "ferr" },
  { name: "rotinas", path: "/routines", like: "dec" },
  { name: "arquivos", path: "/drive", like: "rev" },
  { name: "midia", path: "/media", like: "rev" },
  { name: "time", path: "/team", like: "lista" },
  { name: "agentes", path: "/agents", like: "lista" },
  { name: "propostas", path: "/proposals", like: "dec" },
  { name: "quadros", path: "/kanban", like: "crono" },
  { name: "whatsapp", path: "/whatsapp", like: "lista" },
];
