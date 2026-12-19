// Mockup for #2759: a visitor's name asked in a dialog (bottom sheet ≤800px), not in the composer's place.
// Token values from web/src/tokens.css; chrome mirrors HudDialog.module.css + nightjar.css (nj-frame, nj-field).
import fs from "fs";
const T = {
  dark: { bg0:"#0d0e10", bg1:"#131418", bg2:"#1a1c21", t1:"#e8e9ec", t2:"#a7abb3", t3:"#6f747d", line:"rgba(255,255,255,0.08)", lineS:"rgba(255,255,255,0.14)", border:"rgba(255,255,255,0.14)", accent:"#ffb000", onA:"#120c00", accT:"#ffb000", hud:"#ffb000", hudDim:"rgba(255,176,0,.45)", down:"#c02020", dangerT:"#ff8a80", scrim:"rgba(13,14,16,.72)" },
  light:{ bg0:"#e7e8ea", bg1:"#f2f3f5", bg2:"#ffffff", t1:"#14161a", t2:"#41454d", t3:"#6f747d", line:"rgba(10,12,16,0.12)", lineS:"rgba(10,12,16,0.2)", border:"rgba(10,12,16,0.2)", accent:"#ffb000", onA:"#120c00", accT:"#825e0e", hud:"#ad7a09", hudDim:"rgba(173,122,9,.45)", down:"#c02020", dangerT:"#a51b1b", scrim:"rgba(231,232,234,.72)" },
};
const v = t => Object.entries(t).map(([k,x])=>`--${k}:${x}`).join(";");
const turns = `<div class="turns">
  <div class="turn you"><span class="who">MARCUS</span><p>Can you check why the nightly backup on the staging box failed?</p></div>
  <div class="turn agent"><span class="who">AGENT</span><p>The backup job ran out of disk on <code>/var/backups</code>. I pruned archives older than 14 days; there is 41&nbsp;GB free now and a manual run just finished green.</p></div>
</div>`;
const head = `<header class="sh"><span class="mk"></span><span class="mono">SHARED SESSION</span><span class="mono dim ttl">· staging backups</span><span class="live">● LIVE</span></header>`;
const guestBar = `<footer class="comp guest"><div class="gl"><span class="mono t3">YOU'RE WATCHING AS A GUEST</span><span class="gs">To write to the agent, say who you are first.</span></div><button class="pri">Join to write</button></footer>`;
const composer = (name, focus=false, draft="") => `<footer class="comp"><div class="row"><div class="ta${draft?"":" ph"}${focus?" focus":""}">${draft||"Message the agent…"}${focus?"<span class='caret'></span>":""}</div><button class="pri">Send</button></div><p class="hint">Sending as <b>${name}</b> · <u>change name</u></p></footer>`;
// state: "empty" | "typed" | "saving" | "error" | "rename"
function dialog(state, sheet) {
  const val = { empty:"", typed:"Anna", saving:"Anna", error:"‮anna", rename:"Anna (QA)" }[state];
  const title = state==="rename" ? "Change your name" : "Who's writing?";
  const go = state==="rename" ? "Save" : "Continue";
  const busy = state==="saving";
  const err = state==="error";
  return `<div class="scrim"></div><div class="dlg${sheet?" sheet":""}" role="dialog"${busy?' aria-busy="true"':""}>
    <div class="dh"><h2 class="tag">${title}</h2></div>
    <p class="lede">Your name is shown with every message you send in this session.</p>
    <label class="lbl">YOUR NAME</label>
    <div class="in${err?" bad":""}${state==="empty"||state==="typed"||state==="rename"?" focus":""}">${val?`<span>${err?"&#x202E;anna":val}</span>`:""}${state==="empty"||state==="typed"||state==="rename"?"<span class='caret'></span>":""}</div>
    ${err?`<p class="err" role="alert">That name can't be used: it contains a hidden or control character. Type it again without it.</p>`:""}
    <p class="note">Anyone can type any name, so it isn't a verified identity.</p>
    ${busy?`<p class="status" role="status">Saving your name…</p>`:""}
    <div class="acts"><button class="gh">Cancel</button><button class="pri${state==="empty"||busy?" dis":""}">${busy?"Saving…":go}</button></div>
  </div>`;
}
function frame(theme, w, h, foot, overlay="", cap="") {
  return `<figure><figcaption>${cap}</figcaption><div class="ph${w<=800?" phone":""}" style="${v(T[theme])};width:${w}px;height:${h}px">${head}${turns}${foot}${overlay}</div></figure>`;
}
const css = `*{box-sizing:border-box}body{margin:0;padding:24px;background:#2a2c31;font-family:Inter,"DejaVu Sans",sans-serif;color:#ddd}
button{font-family:inherit;font-size:inherit;color:inherit;background:none;border:0;padding:0}
h1{font:600 20px Inter;margin:0 0 4px}h3{font:600 15px Inter;margin:26px 0 10px;color:#ffb000}.note0{font-size:13px;color:#bbb;max-width:1150px;line-height:1.45;margin:0 0 4px}
.row0{display:flex;gap:26px;align-items:flex-start;flex-wrap:wrap}figure{margin:0}figcaption{font:12px "DejaVu Sans Mono",monospace;color:#aaa;margin-bottom:6px}
.ph{position:relative;overflow:hidden;display:flex;flex-direction:column;background:var(--bg0);color:var(--t1);border:1px solid #444}
.mono{font:500 10px "DejaVu Sans Mono",monospace;letter-spacing:.16em;text-transform:uppercase}.dim{color:var(--t3)}.t3{color:var(--t3)}
.ttl{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.sh{flex:none;height:48px;display:flex;align-items:center;gap:8px;padding:0 16px;background:var(--bg1);border-bottom:1px solid var(--hud);white-space:nowrap}
.mk{flex:none;width:18px;height:18px;background:var(--accent);clip-path:polygon(0 0,75% 0,100% 25%,100% 100%,0 100%)}
.live{margin-left:auto;font:600 10px "DejaVu Sans Mono",monospace;letter-spacing:.12em;color:#3fbf6f}
.turns{flex:1;overflow:hidden;padding:16px;display:flex;flex-direction:column;gap:14px}
.turn{max-width:560px}.turn p{margin:4px 0 0;font-size:14px;line-height:1.5}.who{font:600 10px "DejaVu Sans Mono",monospace;letter-spacing:.14em;color:var(--t3)}
.turn.agent{padding:10px 12px;border-left:2px solid var(--hud);background:var(--bg1)}
code{font:12px "DejaVu Sans Mono",monospace;background:var(--bg2);padding:1px 4px}
.comp{flex:none;padding:10px 16px 14px;background:var(--bg1);border-top:1px solid var(--lineS)}
.guest{display:flex;align-items:center;gap:12px}.gl{flex:1;display:flex;flex-direction:column;gap:3px;min-width:0}.gs{font-size:13px;color:var(--t2)}
.pri{flex:none;min-height:44px;padding:0 16px;background:var(--accent);color:var(--onA);font:700 12px "DejaVu Sans Mono",monospace;letter-spacing:.12em;text-transform:uppercase;clip-path:polygon(8px 0,100% 0,100% calc(100% - 8px),calc(100% - 8px) 100%,0 100%,0 8px)}
.pri.dis{opacity:.55}
.gh{min-height:44px;padding:0 16px;background:color-mix(in srgb,var(--t1) 6%,var(--bg1));border:1px solid var(--border);color:var(--t2);font:600 12px "DejaVu Sans Mono",monospace;letter-spacing:.12em;text-transform:uppercase}
.gh[disabled]{opacity:.55}
.row{display:flex;gap:8px;align-items:flex-end}.ta{flex:1;min-height:44px;padding:11px;border:1px solid var(--border);background:var(--bg2);font-size:16px;display:flex;align-items:center}.ta.ph{color:var(--t3)}
.focus{border-color:var(--hud)!important;outline:2px solid var(--accT);outline-offset:-3px}
.hint{margin:6px 0 0;font-size:12px;color:var(--t2)}
.caret{display:inline-block;width:1px;height:19px;background:var(--t1);margin-left:1px}
.scrim{position:absolute;inset:0;background:var(--scrim)}
/* nj-frame: 1px --hud-dim edge, 2px --hud top rail, top-left chamfer (--cut 14px) */
.dlg{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(440px,calc(100% - 48px));padding:16px 20px 16px;background:var(--bg1);
  border:1px solid var(--hudDim);border-top:2px solid var(--hud);clip-path:polygon(14px 0,100% 0,100% calc(100% - 14px),calc(100% - 14px) 100%,0 100%,0 14px);
  filter:drop-shadow(0 18px 40px rgba(0,0,0,.4))}
.dlg.sheet{left:0;right:0;top:auto;bottom:0;transform:none;width:auto;border-left:0;border-right:0;border-bottom:0;padding-bottom:18px;clip-path:polygon(14px 0,100% 0,100% 100%,0 100%,0 14px)}
.dh{display:flex;align-items:center;margin-bottom:10px}
.tag{display:inline-flex;align-items:center;gap:8px;margin:0;font:600 11px "DejaVu Sans",sans-serif;letter-spacing:.18em;text-transform:uppercase;color:var(--t1)}
.tag::before{content:"";width:22px;height:10px;background:repeating-linear-gradient(-45deg,var(--hud) 0 3px,transparent 3px 6px);opacity:.85}
.lede{margin:0 0 14px;font-size:14px;line-height:1.45;color:var(--t2)}
.lbl{display:block;margin-bottom:6px;font:500 10px "DejaVu Sans Mono",monospace;letter-spacing:.18em;color:var(--t3)}
.in{min-height:44px;padding:8px 12px;border:1px solid var(--border);background:var(--bg2);font-size:16px;display:flex;align-items:center}
.in.bad{border-color:var(--down)}
.err{margin:10px 0 0;padding:8px 12px;font-size:12px;line-height:1.45;color:var(--dangerT);background:color-mix(in srgb,var(--down) 8%,var(--bg2));border-left:3px solid var(--down)}
.note{margin:8px 0 14px;font-size:12px;line-height:1.45;color:var(--t2)}
.status{margin:-6px 0 12px;font:500 10px "DejaVu Sans Mono",monospace;letter-spacing:.16em;text-transform:uppercase;color:var(--accT)}
.acts{display:flex;justify-content:flex-end;gap:8px}
.sheet .acts{flex-direction:column-reverse;align-items:stretch}.sheet .acts button{width:100%}`;
const html = b => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${b}</body></html>`;
fs.writeFileSync("share1.html", html(`<h1>Public share: naming yourself without a look-alike message box (#2759)</h1>
<p class="note0">Until the visitor has a name, the composer slot has <b>no text input</b>, only a bar with <b>Join to write</b>. The button opens the share bundle's own native <code>&lt;dialog&gt;</code> with HudDialog's NIGHTJAR chrome. It is a <b>bottom sheet at ≤800px</b> (actions stacked, primary on top) and a centred 440px dialog above. The name field is 16px (<code>--fs-input</code>, no iOS zoom), every target is 44px, and focus is the inset accent ring. After every successful save the dialog closes and focus lands in “Message the agent…”.</p>
<h3>Phone · dark (412px)</h3><div class="row0">
${frame("dark",412,700,guestBar,"","1 · guest: no input in the composer slot")}
${frame("dark",412,700,guestBar,dialog("typed",true),"2 · Join to write → bottom sheet, field focused")}
${frame("dark",412,700,composer("Anna",true),"","3 · saved: the real composer, focused")}</div>`));
fs.writeFileSync("share2.html", html(`<h3>Desktop (1100px) · dark and light</h3><div class="row0" style="flex-direction:column">
${frame("dark",1100,520,guestBar,dialog("empty",false),"dark · centred dialog, empty field (Continue disabled)")}
${frame("light",1100,520,guestBar,dialog("error",false),"light · 422: the name was refused, the dialog stays open")}</div>`));
fs.writeFileSync("share3.html", html(`<h3>Phone · light (360px) and states</h3><div class="row0">
${frame("light",360,700,guestBar,"","guest bar at 360px")}
${frame("light",360,700,guestBar,dialog("saving",true),"saving: Continue disabled, Cancel stays live, status line")}
${frame("light",360,700,composer("Anna (QA)",false,"Can you also check the weekly job?"),dialog("rename",true),"change name → same sheet, prefilled; draft kept")}
${frame("dark",360,700,guestBar,dialog("error",true),"dark · 422 in the sheet")}</div>`));
