import fs from "fs";
const I = JSON.parse(fs.readFileSync("/tmp/claude-1000/icons.json","utf8"));
const ic = (n, s=18) => I[n].replace(/width="18"/, `width="${s}"`).replace(/height="18"/, `height="${s}"`);
const T = {
  dark: { bg0:"#0d0e10", bg1:"#131418", bg2:"#1a1c21", t1:"#e8e9ec", t2:"#a7abb3", t3:"#6f747d", line:"rgba(255,255,255,0.08)", lineS:"rgba(255,255,255,0.14)", accent:"#ffb000", onA:"#120c00", accT:"#ffb000", hud:"#ffb000" },
  light:{ bg0:"#e7e8ea", bg1:"#f2f3f5", bg2:"#ffffff", t1:"#14161a", t2:"#41454d", t3:"#6f747d", line:"rgba(10,12,16,0.12)", lineS:"rgba(10,12,16,0.2)", accent:"#ffb000", onA:"#120c00", accT:"#825e0e", hud:"#ad7a09" },
};
const vars = (t) => Object.entries({"--bg-0":t.bg0,"--bg-1":t.bg1,"--bg-2":t.bg2,"--text-1":t.t1,"--text-2":t.t2,"--text-3":t.t3,"--line":t.line,"--line-strong":t.lineS,"--accent":t.accent,"--on-accent":t.onA,"--accent-text":t.accT,"--hud":t.hud}).map(([k,v])=>`${k}:${v}`).join(";");
const SECTIONS = [
  { id:"dash", label:"Dashboard", icon:"LayoutDashboard", kids:[] },
  { id:"hq", label:"HQ", icon:"Crosshair", kids:[["Missions","Crosshair"],["Notifications","Bell",12],["Projects","FolderKanban"]] },
  { id:"sessions", label:"Sessions", icon:"TerminalSquare", kids:[["Sessions map","Network"],["Rooms","MessagesSquare"]] },
  { id:"workflows", label:"Workflows", icon:"Repeat", kids:[["Automations","CalendarClock"]] },
  { id:"library", label:"Library", icon:"Library", kids:[["Skills","FileText"],["Specialists","UsersRound"],["Playbooks","Workflow"],["Memory","Brain"],["Reports","Package"],["Tools","Plug"]] },
];
const mark = `<span class="mark"><svg viewBox="0 0 24 24" width="22" height="22"><path d="M2 2h16l4 4v16H2z" fill="var(--accent)"/><path d="M6 8l4 4-4 4" stroke="var(--on-accent)" stroke-width="2.4" fill="none"/><path d="M12 16h6" stroke="var(--on-accent)" stroke-width="2.4"/></svg></span>`;
function bar({ section="sessions", working=true, list=true, open=false, bell=12, relay=false } = {}) {
  const s = SECTIONS.find(x=>x.id===section);
  return `<header class="bar">
    ${mark}
    ${list ? `<button class="tile">${ic("Menu",20)}</button>` : ""}
    <button class="switch${open?" open":""}"><span class="sw-ic">${ic(s.icon,17)}</span><span class="sw-lbl">${s.label}</span><span class="sw-chev">${ic("ChevronDown",15)}</span></button>
    <span class="corner">
      ${relay ? `<button class="tile relay" title="Relay connection"><span class="rled"></span></button>` : ""}
      ${working ? `<button class="tile work"><span class="led"></span><span class="n">1</span></button>` : ""}
      <button class="tile">${ic("MessageSquare",19)}</button>
      <button class="tile">${ic("Bell",19)}${bell?`<span class="badge">${bell}</span>`:""}</button>
      <button class="tile op"><span class="av">MB</span></button>
    </span>
  </header>`;
}
function sheet(section="sessions", sub=null) {
  const rows = SECTIONS.filter(s=>s.id!=="dash").map(s => `
    <a class="sec${s.id===section && !sub ? " cur":""}${s.id===section?" in":""}"><span class="si">${ic(s.icon,18)}</span>${s.label}</a>
    ${s.kids.length ? `<div class="kids">${s.kids.map(([l,i,c])=>`<a class="kid${sub===l?" cur":""}"><span class="ki">${ic(i,15)}</span><span class="kl">${l}</span>${c?`<span class="cnt">${c}</span>`:""}</a>`).join("")}</div>` : ""}`).join("");
  return `<div class="scrim"></div><div class="sheet"><div class="grab"></div><div class="sh-head"><span class="sh-t">Go to</span></div><nav class="list">${rows}</nav><button class="cancel">Cancel</button></div>`;
}
const page = `<div class="page"><div class="pane"><div class="ph"><span class="dot"></span><span class="mono">CCA</span><span class="mono dim">Marcus private: career +…</span></div><div class="body"><p>Vor dem Merge habe ich geprüft:</p><ul><li><b>Tests:</b> Die zwei Unit-Tests laufen fehlerfrei.</li><li><b>Quellen:</b> Die drei PDFs sind neu unter <code>sources/originals/</code>.</li><li><b>Trennung:</b> Der Life-PR ändert nichts außerhalb von <code>life/</code>.</li></ul><p>PR #12 wurde zuerst als nicht mergebar gemeldet …</p></div></div></div>`;
function phone(theme, w, h, opts={}, label="") {
  return `<figure><figcaption>${label}</figcaption><div class="phone${w<360?" narrow":""}" style="${vars(T[theme])};width:${w}px;height:${h}px">${bar(opts)}${page}${opts.open?sheet(opts.section||"sessions", opts.sub):""}</div></figure>`;
}
const css = `
*{box-sizing:border-box} body{margin:0;padding:24px;background:#2a2c31;font-family:Inter,"DejaVu Sans",sans-serif;color:#ddd}
button{font-family:inherit;font-size:inherit;color:inherit;background:none;border:0;padding:0}
h1{font:600 20px Inter;margin:0 0 4px} h2{font:600 15px Inter;margin:28px 0 10px;color:#ffb000} .note{font-size:13px;color:#bbb;max-width:1100px;margin:0 0 6px;line-height:1.45}
.row{display:flex;gap:28px;align-items:flex-start;flex-wrap:wrap}
figure{margin:0} figcaption{font:12px "DejaVu Sans Mono",monospace;color:#aaa;margin-bottom:6px}
.phone{position:relative;overflow:hidden;background:var(--bg-0);color:var(--text-1);border:1px solid #444;display:flex;flex-direction:column}
.mono{font:400 11px "DejaVu Sans Mono",monospace;letter-spacing:.08em;text-transform:uppercase}
.bar{flex:none;height:52px;display:flex;align-items:center;gap:2px;padding:0 6px 0 8px;background:var(--bg-1);border-bottom:1px solid var(--hud);box-shadow:0 1px 12px color-mix(in srgb,var(--hud) 18%,transparent)}
.mark{display:flex;align-items:center;justify-content:center;width:32px;height:44px;margin-left:-6px}
.tile{position:relative;width:36px;height:44px;display:flex;align-items:center;justify-content:center;color:var(--text-2);flex:none}
.switch{flex:0 1 auto;min-width:52px;height:44px;display:flex;align-items:center;gap:7px;padding:0 10px 0 11px;margin-left:2px;color:var(--text-1);
  background:color-mix(in srgb,var(--text-1) 6%,var(--bg-1));border:1px solid var(--line-strong);clip-path:polygon(0 0,calc(100% - 8px) 0,100% 8px,100% 100%,0 100%)}
.switch.open{border-color:var(--hud)}
.sw-ic{display:flex;color:var(--accent-text)} .sw-lbl{font:600 12px "DejaVu Sans Mono",monospace;letter-spacing:.1em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.sw-chev{display:flex;color:var(--text-2)} .switch.open .sw-chev{transform:rotate(180deg)}
.corner{margin-left:auto;display:flex;align-items:center;gap:2px}
.work{gap:4px;font:600 12px "DejaVu Sans Mono",monospace;color:var(--text-1)} .led{width:7px;height:7px;border-radius:50%;background:var(--status-degraded,#f59e0b)}
.badge{position:absolute;top:7px;right:4px;min-width:16px;height:15px;padding:0 3px;background:var(--accent);color:var(--on-accent);font:700 10px/15px "DejaVu Sans Mono",monospace;text-align:center}
.av{width:30px;height:30px;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--text-1) 10%,var(--bg-1));border:1px solid var(--line-strong);font:600 11px "DejaVu Sans Mono",monospace;color:var(--text-1)}
.page{flex:1;padding:8px;min-height:0} .pane{border:1px solid var(--hud);height:100%;background:var(--bg-1)}
.ph{display:flex;gap:8px;align-items:center;padding:12px;border-bottom:1px solid var(--line)} .dim{color:var(--text-3)} .dot{width:7px;height:7px;border-radius:50%;background:#3fbf6f}
.body{padding:4px 18px;font-size:15px;line-height:1.55;color:var(--text-1)} code{font:13px "DejaVu Sans Mono",monospace;background:var(--bg-2);padding:1px 4px} ul{padding-left:18px}
.scrim{position:absolute;inset:52px 0 0 0;background:color-mix(in srgb,var(--bg-0) 72%,transparent)}
.sheet{position:absolute;left:0;right:0;bottom:0;max-height:calc(100% - 64px);display:flex;flex-direction:column;background:var(--bg-1);border-top:2px solid var(--hud);box-shadow:0 -8px 30px rgba(0,0,0,.35)}
.grab{width:36px;height:4px;background:var(--line-strong);margin:8px auto 0}
.sh-head{display:flex;align-items:center;height:40px;padding:0 16px}
.cancel{height:48px;margin:0 8px 10px;border:1px solid var(--line-strong);font:600 12px "DejaVu Sans Mono",monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--text-2)}
.sh-t{font:600 11px "DejaVu Sans Mono",monospace;letter-spacing:.14em;text-transform:uppercase;color:var(--text-2)}
.list{overflow:auto;padding:0 8px 8px}
.sec{display:flex;align-items:center;gap:12px;height:46px;padding:0 10px;font:600 15px Inter;color:var(--text-1);border-left:2px solid transparent;margin-top:2px}
.sec .si{display:flex;color:var(--text-2)} .sec.in .si{color:var(--accent-text)}
.cur{background:color-mix(in srgb,var(--accent) 14%,var(--bg-1));border-left:2px solid var(--accent) !important}
.kids{display:grid;grid-template-columns:1fr 1fr;gap:2px 6px;padding:0 0 6px 34px}
.kid{display:flex;align-items:center;gap:9px;height:44px;padding:0 10px;font:400 14px Inter;color:var(--text-2);border-left:2px solid transparent;min-width:0}
.kid .ki{display:flex;color:var(--text-3)} .kl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.kid.cur{color:var(--text-1)}
.cnt{margin-left:auto;min-width:18px;height:16px;padding:0 4px;background:var(--accent);color:var(--on-accent);font:700 10px/16px "DejaVu Sans Mono",monospace;text-align:center}
.narrow .sw-lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)} .narrow .switch{padding:0 8px}
.rled{width:8px;height:8px;border-radius:50%;background:#3fbf6f}
.cmp{display:flex;gap:12px;align-items:center}
`;
const html = (body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style></head><body>${body}</body></html>`;
const b1 = html(`<h1>Phone top bar (≤800px) — proposal</h1>
<p class="note">Five section tiles and four chevron plates (13 controls at 26px) become <b>one section switcher</b>: the current section's icon and name, with one chevron. <b>The logo is the Dashboard link</b>, so Dashboard has no entry of its own on a phone. Every icon control (list toggle, working mark, HQ, bell, operator) is <b>one fixed 36×44 tile at every width</b>. Only the switcher's label gives way. The badge sits inside its tile. Above 800px nothing changes except that the logo links to the Dashboard.</p>
<h2>Dark · 412px (the screenshot's width)</h2>
<div class="row">${phone("dark",412,560,{section:"sessions"},"bar · session route")}${phone("dark",412,860,{section:"sessions",open:true},"switcher open · bottom sheet")}${phone("dark",412,860,{section:"library",open:true,sub:"Skills",working:false},"on Library → Skills")}</div>`);
const b2 = html(`<h1>Phone top bar — light theme, narrow widths, tablet</h1>
<h2>Light · 412px</h2>
<div class="row">${phone("light",412,560,{section:"sessions"},"bar · session route")}${phone("light",412,860,{section:"hq",open:true,sub:"Notifications"},"on HQ → Notifications (with count)")}</div>
<h2>Narrowest widths (dark) — icon tiles stay 36×44; only the switcher label clips (ellipsis; below 360px visually hidden, still the accessible name)</h2>
<div class="row" style="flex-direction:column;gap:14px">${phone("dark",320,140,{section:"workflows"},"320px · working mark on")}${phone("dark",320,140,{section:"sessions",relay:true},"320px · relay plate + working mark (tightest row)")}${phone("dark",320,140,{section:"library",working:false},"320px · nothing running")}${phone("dark",360,140,{section:"sessions"},"360px")}${phone("dark",768,140,{section:"sessions"},"768px (tablet, still ≤800px)")}</div>`);
fs.writeFileSync("/tmp/claude-1000/mock/board1.html", b1);
fs.writeFileSync("/tmp/claude-1000/mock/board2.html", b2);
