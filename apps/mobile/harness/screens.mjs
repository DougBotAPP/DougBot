// Every screen the harness photographs (harness/README.md), by name: its path in the app, the mockup it is measured
// against (the mockups' `phone.html?s=<mock>`), or, for a screen with no mockup, the mocked screen of the same kind
// (`like`), and what to do before the photo (`step`): open the working line's steps, type in the search in place.

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Steps run in the page before the photo; each resolves to a word the shot prints. */
/**
 * The press the steps share: a text node's middle (`find`, its own words exactly), then a pointer and a mouse down,
 * `ms` held, and up (with `click` for a tap; a long press ends without one).
 */
const PRESS = `const find=(words)=>{const tw=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);for(let n=tw.nextNode();n;n=tw.nextNode())if(n.textContent.trim()===words&&n.parentElement)return n.parentElement;return null};const press=async(el,ms,tap)=>{const r=el.getBoundingClientRect();const o={bubbles:true,cancelable:true,composed:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])el.dispatchEvent(new T(n,o));await new Promise(r=>setTimeout(r,ms));const up=[[PointerEvent,"pointerup"],[MouseEvent,"mouseup"]];if(tap)up.push([MouseEvent,"click"]);for(const [T,n] of up)el.dispatchEvent(new T(n,{...o,buttons:0}))};`;

export const STEPS = {
  // The working line's "ver" opens the steps sheet (the `passos` mockup): a finger's down and up on it, as a press.
  ver: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const v=[...document.querySelectorAll("div,span")].find(e=>e.children.length===0&&e.textContent.trim()==="ver");if(v){const r=v.getBoundingClientRect();const o={bubbles:true,cancelable:true,composed:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])v.dispatchEvent(new T(n,o));await w(80);for(const [T,n] of [[PointerEvent,"pointerup"],[MouseEvent,"mouseup"],[MouseEvent,"click"]])v.dispatchEvent(new T(n,{...o,buttons:0}));await w(1600);return document.body.innerText.includes("Agora")?"steps open":"pressed"}await w(300)}return "no ver"})()`,
  // The card's description pressed open to be written in (the `cardedit` mockup, its keyboard aside).
  describe: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const v=[...document.querySelectorAll("[aria-label]")].find(e=>/^Reel de 15s/.test(e.getAttribute("aria-label")||""));if(v){const r=v.getBoundingClientRect();const o={bubbles:true,cancelable:true,composed:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])v.dispatchEvent(new T(n,o));await w(80);for(const [T,n] of [[PointerEvent,"pointerup"],[MouseEvent,"mouseup"],[MouseEvent,"click"]])v.dispatchEvent(new T(n,{...o,buttons:0}));await w(900);const t=document.querySelector("textarea");if(t){t.focus();t.setSelectionRange(t.value.length,t.value.length)}await w(300);return t?"editing":"pressed"}await w(300)}return "no description"})()`,
  // The first week's name pressed to be renamed (the `crono` mockup's head in its lime field).
  rename: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const t=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);let at=null;for(let n=t.nextNode();n;n=t.nextNode()){if(n.textContent.trim()==="Semana 1 · Lançamento"){const g=document.createRange();g.selectNodeContents(n);const r=g.getBoundingClientRect();if(r.width>0){at={x:r.x+r.width/2,y:r.y+r.height/2};break}}}if(at){const v=document.elementFromPoint(at.x,at.y);const o={bubbles:true,cancelable:true,composed:true,clientX:at.x,clientY:at.y,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])v.dispatchEvent(new T(n,o));await w(80);for(const [T,n] of [[PointerEvent,"pointerup"],[MouseEvent,"mouseup"],[MouseEvent,"click"]])v.dispatchEvent(new T(n,{...o,buttons:0}));await w(900);const f=document.activeElement;const typed=f&&(f.tagName==="INPUT"||f.tagName==="TEXTAREA");if(typed)for(let i=0;i<3;i++){await w(250);f.setSelectionRange(f.value.length,f.value.length)}await w(300);return typed?"renaming":"pressed"}await w(300)}return "no list name"})()`,
  // The composer's waveform: a call with the DM's agent, live already in the harness (the `voz` mockup).
  voice: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const v=[...document.querySelectorAll("[aria-label]")].find(e=>/ao vivo com|live voice with/i.test(e.getAttribute("aria-label")||""));if(v){const r=v.getBoundingClientRect();const o={bubbles:true,cancelable:true,composed:true,clientX:r.x+r.width/2,clientY:r.y+r.height/2,pointerId:1,pointerType:"mouse",isPrimary:true,button:0,buttons:1};for(const [T,n] of [[PointerEvent,"pointerdown"],[MouseEvent,"mousedown"]])v.dispatchEvent(new T(n,o));await w(80);for(const [T,n] of [[PointerEvent,"pointerup"],[MouseEvent,"mouseup"],[MouseEvent,"click"]])v.dispatchEvent(new T(n,{...o,buttons:0}));await w(2200);return location.pathname}await w(300)}return "no voice button"})()`,
  // Procurar in place, with words typed (the owner's search in place).
  // The widget row swiped to its second page (the `listapg` mockup): its scroller moved one page.
  widgetPage2: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));for(let k=0;k<20;k++){const row=[...document.querySelectorAll("div")].find(e=>e.scrollWidth>e.clientWidth+80&&e.clientWidth>250&&/(auto|scroll)/.test(getComputedStyle(e).overflowX)&&e.getBoundingClientRect().top<420);if(row){await w(1200);const pages=Math.max(2,Math.round(row.scrollWidth/row.clientWidth));const page=(row.scrollWidth-row.clientWidth)/(pages-1);for(let i=0;i<3;i++){row.scrollLeft=page;row.dispatchEvent(new Event("scroll"));await w(400)}return "page "+Math.round(row.scrollLeft/page+1)}await w(300)}return "no widget row"})()`,
  // A widget held until the row is edited (the `listaedit` mockup): a finger down 0.7 s, then up.
  holdWidget: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));${PRESS}for(let k=0;k<20;k++){const t=find("esperando");if(t){await press(t,700);await w(900);return document.querySelector('[aria-label="Adicionar widget"]')?"editing":"held"}await w(300)}return "no widget"})()`,
  // Then "+ Widget" (the `addedit` mockup): the sheet of every widget there is.
  addWidget: `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));${PRESS}for(let k=0;k<20;k++){const t=find("esperando");if(t){await press(t,700);await w(900);const add=document.querySelector('[aria-label="Adicionar widget"]');if(!add)return "not editing";await press(add,80,true);await w(1200);return "adding"}await w(300)}return "no widget"})()`,
  search: (words) =>
    `(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms));const i=[...document.querySelectorAll("input")].find(x=>x.placeholder==="Procurar");if(!i)return "no field";i.focus();await w(700);if(${JSON.stringify(words)}){const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;set.call(i,${JSON.stringify(words)});i.dispatchEvent(new Event("input",{bubbles:true}))}await w(1800);return "search"})()`,
};

/**
 * Where a drag holds and how far it moves (shoot.mjs `--drag`): the middle of the words `words` on screen (a text of
 * its own, even inside a text with more in it, as a list's name beside its dates), `ox` to its right, moved by
 * (dx, dy). The finger stays down for the photo.
 */
export const dragAt = (words, dx, dy, ox = 0) =>
  `(()=>{const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);for(let n=w.nextNode();n;n=w.nextNode()){if(n.textContent.trim()!==${JSON.stringify(words)})continue;const g=document.createRange();g.selectNodeContents(n);const r=g.getBoundingClientRect();if(r.width>0&&r.x<innerWidth)return {x:Math.min(r.x+r.width/2+${ox},innerWidth-48),y:r.y+r.height/2,dx:${dx},dy:${dy}}}return null})()`;

export const SCREENS = [
  // The mocked screens (the mockups' phone.html, both themes).
  { name: "lista", path: "/", mock: "lista" },
  { name: "wslista", path: "/", mock: "wslista" },
  // The widget row's three mocked states: its second page, held to edit, and "+ Widget"'s sheet (`mockQuery`: the
  // mockup's own address after `?s=`).
  { name: "listapg", path: "/", mock: "listapg", mockQuery: "lista&pg=1", step: "widgetPage2" },
  { name: "listaedit", path: "/", mock: "listaedit", mockQuery: "lista&edit=1", step: "holdWidget" },
  { name: "addedit", path: "/", mock: "addedit", mockQuery: "add&edit=1", step: "addWidget" },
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
  { name: "voz", path: `/chat/${id(101)}`, mock: "voz", step: "voice" },
  { name: "crono", path: "/portal/client/cafe-aurora", mock: "crono", step: "rename" },
  // The board's drags, held for the photo as the mockups hold them: a card held by its right end where the mockup
  // draws it, the finger over the second week, so the card says the day it would take there ("5 dez → 12 dez"); the
  // second week carried over the first.
  {
    name: "cronodrag",
    path: "/portal/client/cafe-aurora",
    mock: "cronodrag",
    drag: dragAt("5 jeitos de pedir seu café", 74, 50, 150),
  },
  { name: "listdrag", path: "/portal/client/cafe-aurora", mock: "listdrag", drag: dragAt("Semana 2", -270, 135) },
  { name: "cardedit", path: "/portal/card/pc-1?client=cafe-aurora", mock: "cardedit", step: "describe" },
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
  { name: "contas-reserva", path: "/backup-accounts", like: "conta" },
  { name: "memoria", path: "/memory", like: "lista" },
  { name: "wiki", path: "/wiki", like: "lista" },
  { name: "tarefas", path: "/issues", like: "dec" },
  { name: "paineis", path: "/dashboards", like: "ferr" },
  { name: "rotinas", path: "/routines", like: "dec" },
  { name: "arquivos", path: "/drive", like: "rev" },
  { name: "arquivos-pasta", path: "/drive?folder=00000000-0000-4000-8000-000000000952", like: "rev" },
  { name: "midia", path: "/media", like: "rev" },
  { name: "time", path: "/team", like: "lista" },
  { name: "escritorio", path: "/office", like: "lista" },
  { name: "agentes", path: "/agents", like: "lista" },
  { name: "propostas", path: "/proposals", like: "dec" },
  { name: "quadros", path: "/kanban", like: "crono" },
  { name: "whatsapp", path: "/whatsapp", like: "lista" },
];
