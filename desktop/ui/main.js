import {checkRelay} from "./relay.js";
const $=(s,r=document)=>r.querySelector(s);
const $$=(s,r=document)=>[...r.querySelectorAll(s)];
const call=(action,options={})=>window.__TAURI_INTERNALS__.invoke("setup",{action,options});
const reduce=matchMedia("(prefers-reduced-motion: reduce)");
const stage=$("#stage"),video=$("video"),still=$(".photo img");
const CONNECT="battlelabos.com/connect";
const MARK='<svg viewBox="0 0 100 120" aria-hidden="true"><path class="plate" d="M14 6 H94 V72 L78 88 H6 V14 Z"/><path d="M26 24 L50 47 L26 70" fill="none" stroke="#120c00" stroke-width="13"/><rect x="56" y="62" width="24" height="11" fill="#120c00"/><g class="chev" fill="none" stroke-width="5"><path d="M30 96 L50 106 L70 96"/><path d="M30 105 L50 115 L70 105" opacity=".55"/></g></svg>';

/* ---------- motion, audio, captions ---------- */
function motion(){
  video.hidden=reduce.matches;
  still.hidden=!reduce.matches;
  if(reduce.matches)video.pause();else video.play().catch(()=>{still.hidden=false;video.hidden=true});
}
motion();reduce.onchange=motion;
let muted=localStorage.getItem("mute")==="1",step=0,committed=false,login=null,busy=false;
let startup=true,checking=null,started=performance.now(),words=[];
const voice=new Audio(), bed=new Audio("/audio/bed.mp3"), effect=new Audio("/audio/sfx-g2.mp3");
const lines=fetch("/audio/vo.json").then(r=>r.json());
voice.volume=.82;bed.loop=true;bed.volume=.28;effect.volume=.15;
const cues=[];
function sfx(name,volume){
  if(muted)return;
  const a=new Audio("/audio/"+name+".mp3");a.volume=volume;cues.push(a);
  a.onended=a.onerror=()=>cues.splice(cues.indexOf(a),1);
  a.play().catch(()=>{});
}
const ctx=new AudioContext(),meter=ctx.createAnalyser();
ctx.createMediaElementSource(voice).connect(meter);meter.connect(ctx.destination);
const wave=$("#wave").getContext("2d"), samples=new Uint8Array(512);
function paint(now){
  meter.getByteTimeDomainData(samples);
  wave.clearRect(0,0,576,60);
  const live=!voice.paused&&!voice.ended;
  for(let i=0;i<72;i++){
    const rest=12+34*Math.abs(Math.sin(i*1.7)*Math.cos(i*.37));
    const h=!live?rest:reduce.matches?18:Math.min(58,rest*.6+Math.abs(samples[i*7]-128)*1.7);
    wave.fillStyle=live?"#ffb000":"rgba(255,176,0,.45)";
    wave.fillRect(i*8,30-h/2,4,h);
  }
  if(words.length){
    const lit=!live||reduce.matches?words.length:Math.ceil(words.length*Math.min(1,(voice.currentTime+.25)/(voice.duration||1e9)));
    words.forEach((w,i)=>w.classList.toggle("lit",i<lit));
  }
  $("#clock").textContent=stamp(now-started,true);
  requestAnimationFrame(paint);
}
function stamp(ms,hours){
  const s=Math.max(0,Math.floor(ms/1000)),p=n=>String(n).padStart(2,"0");
  return (hours?p(Math.floor(s/3600))+":":"")+p(Math.floor(s/60)%60)+":"+p(s%60);
}
requestAnimationFrame(paint);
function audio(){
  voice.muted=bed.muted=effect.muted=muted;cues.forEach(a=>a.muted=muted);
  $("#mute span").textContent=muted?"Sound off":"Sound on";
  $("#mute").classList.toggle("off",muted);
  if(!muted){ctx.resume();bed.play().catch(()=>{});}
}
audio();
$("#mute").onclick=()=>{muted=!muted;localStorage.setItem("mute",muted?"1":"0");audio()};
document.addEventListener("pointerdown",audio,{once:true});
voice.onended=()=>bed.volume=.28;
function caption(text){
  const box=$("#caption");box.replaceChildren();
  words=text.split(" ").map(word=>{
    const s=document.createElement("span");s.textContent=word+" ";box.append(s);return s;
  });
}
async function say(id){
  const line=(await lines)[id];if(!line)return;
  caption(line.text);
  voice.src="/audio/vo/"+id+".mp3";bed.volume=.1;
  voice.play().catch(()=>{bed.volume=.28});
}
function quiet(text){voice.pause();bed.volume=.28;caption(text)}

/* ---------- shared chrome ---------- */
function notice(text){const n=$("#notice");if(n)n.textContent=text}
function show(n,name,html){
  step=n;
  $$("#steps span").forEach((el,i)=>{el.className=i===n?"on":i<n?"done":""});
  stage.className="";void stage.offsetWidth;
  stage.className=name;stage.innerHTML=html;stage.scrollTop=0;
  $$("[data-in]",stage).forEach((el,i)=>el.style.setProperty("--i",i));
  $("#leave span").textContent=committed?"Close setup":"Abort";
  if(n&&!reduce.matches){
    effect.currentTime=0;effect.play().catch(()=>{});
    const sweep=$("#sweep");sweep.className="";void sweep.offsetWidth;sweep.className="go";
  }
}
function text(err,fallback){return typeof err==="string"?err:fallback}
/* One native call at a time. Every control waits for the answer. */
async function guard(fn){
  if(busy)return;
  busy=true;document.body.classList.add("busy");
  try{await fn()}catch(err){notice(text(err,"That action failed. Try again."))}
  finally{busy=false;document.body.classList.remove("busy")}
}
function primary(label,fn,key="Enter"){
  const b=$("#go");
  b.replaceChildren(document.createTextNode(label));
  if(fn){const k=document.createElement("kbd");k.textContent=key;b.append(k)}
  b.disabled=!fn;b.onclick=fn?()=>guard(fn):null;
}
function dialog({tone,kick,t1,t2,body,note,actions,list}){
  const m=$("#modal");
  m.className=tone||"";$("#mkick").textContent=kick;$("#mt1").textContent=t1;$("#mt2").textContent=t2;
  $("#mbody").textContent=body;$("#mnote").textContent=note||"";
  $("#mlist").hidden=!list;
  $("#mlist").replaceChildren(...(list||[]).map(line=>{const li=document.createElement("li");li.textContent=line;return li}));
  $("#mactions").replaceChildren(...actions.map(([label,fn],i)=>{
    const b=document.createElement("button");b.className=i?"btn":"btn primary";b.textContent=label;
    b.onclick=()=>{m.hidden=true;stage.inert=false;guard(fn)};
    return b;
  }));
  m.hidden=false;stage.inert=true;$("#mactions button").focus();
}
async function leave(){
  checking?.abort();
  if(!committed&&step===1)notice("Stopping after the current operation. Waiting for rollback…");
  await call("cancel");
}
$("#leave").onclick=()=>leave().catch(()=>{});
$("#site").onclick=()=>call("website").catch(()=>{});
$("#full").onclick=async()=>{
  const full=await call("fullscreen");
  $("#full span").textContent=full?"Windowed":"Full screen";
};
document.addEventListener("keydown",ev=>{
  if(ev.ctrlKey||ev.altKey||ev.metaKey||ev.repeat)return;
  const target={Escape:"#leave",F11:"#full",m:"#mute",M:"#mute"}[ev.key];
  if(target){ev.preventDefault();$(target).click();}
  if(ev.key==="Enter"&&!ev.target.matches("button,input")){
    ev.preventDefault();
    ($("#modal").hidden?$("#go"):$("#mactions button"))?.click();
  }
});
document.addEventListener("animationend",ev=>{if(ev.animationName==="bootline")document.body.classList.remove("boot")});

/* ---------- 01 briefing ---------- */
const BRIEFING=`
<div class="hero">
  <div class="kicker" data-in><span class="slashes"></span>Incoming transmission · HQ</div>
  <h1 class="title big"><span data-in="title">Operation</span><em data-in="title">Forward</em><em data-in="title">Base</em></h1>
  <p class="lead" data-in>This kit installs <b>BattleLab on this PC</b> in its own Linux runtime. You then choose whether to switch on <b>remote access</b> through the <b>blind relay</b>.</p>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>
  <div class="terms" data-in>
    <label class="check"><input id="accept" type="checkbox"><span class="box"></span>I accept the terms of use</label>
    <button class="btn sm" id="readterms">Read the terms</button>
  </div>
  <div class="actions" data-in>
    <button class="btn primary lg" id="go" disabled>Stand by</button>
    <button class="btn lg" id="abort">Abort<kbd>Esc</kbd></button>
  </div>
  <p class="small" id="caution" data-in>Use a disposable test PC. Keep production credentials and private projects out of this build. Windows may ask to enable WSL2 and restart.</p>
</div>
<div class="stack">
  <div class="panel" data-in="right">
    <div class="phead"><span>Mission objectives</span><span>3 / 3</span></div>
    <ol class="objectives">
      <li data-in><b>01</b><div><h3>Deploy BattleLab to this PC</h3><p>Runs in its own WSL2 runtime, for your Windows account only.</p></div></li>
      <li data-in><b>02</b><div><h3>Decide on remote access</h3><p>Off keeps BattleLab on this PC. On reaches it from any browser through the end-to-end encrypted relay. The relay forwards ciphertext and reads nothing.</p></div></li>
      <li data-in><b>03</b><div><h3>Keep the base running</h3><p>A tray icon shows BattleLab is running. Open, restart or exit it from there.</p></div></li>
    </ol>
  </div>
  <div class="panel plain" data-in="right">
    <div class="phead"><span>Field intel</span></div>
    <dl class="intel">
      <dt class="opt">App</dt><dd class="opt">%LOCALAPPDATA%\\BattleLab\\App</dd>
      <dt>Runtime</dt><dd>WSL2 distribution "BattleLab" · this account only</dd>
      <dt>Build</dt><dd id="build">Unsigned development preview · x64</dd>
      <dt>Status</dt><dd id="found"><i class="led idle"></i>Checking this PC…</dd>
    </dl>
    <div class="supply" id="supply">
      <div class="phead bare"><span>Updates</span><span id="supplynote">Change it later in Settings</span></div>
      <div class="cards" role="radiogroup" aria-label="Update channel">
        <button class="card" id="stable" role="radio" aria-checked="true"><b>Stable</b><span>Tagged releases · verified before install</span></button>
        <button class="card" id="main" role="radio" aria-checked="false"><b>Main</b><span>Development branch · not release-verified</span></button>
      </div>
    </div>
  </div>
</div>`;
/* Draft terms. The same summary is asked by the plain installer. */
const TERMS=[
  "BattleLab is free software under the GNU Affero General Public License version 3.",
  "It is provided as is, without warranty of any kind, express or implied, including fitness for a particular purpose, as far as the law allows.",
  "Agents run commands and change files on your behalf. You are responsible for what they do, for the accounts and keys you connect, and for the terms and costs of those services.",
  "Keep backups. As far as the law allows, the makers of BattleLab are not liable for lost data, lost profit or any other damage from using it.",
  "With remote access on, anyone who holds the login controls BattleLab on this PC. Keep it secret.",
  "Preview builds are unsigned and can change or break without notice.",
  "If you do not accept, close setup. Nothing is installed.",
];
let mode="Deploy",channel="stable",accepted=false;
function terms(){
  dialog({tone:"info",kick:"Terms of use",t1:"Terms of",t2:"use",
    body:"Read these before you deploy. More about BattleLab is at battlelabos.com.",list:TERMS,
    actions:[["Accept ▶",async()=>{$("#accept").checked=true;$("#accept").onchange()}],["Close",async()=>{}]]});
}
function supply(name){
  channel=name;
  $("#stable").setAttribute("aria-checked",name==="stable");
  $("#main").setAttribute("aria-checked",name==="main");
}
async function start(){
  show(0,"briefing",BRIEFING);
  $("#abort").onclick=()=>$("#leave").click();
  $("#stable").onclick=()=>supply("stable");
  $("#main").onclick=()=>supply("main");
  $("#readterms").onclick=terms;
  $("#accept").checked=accepted;
  let known=false;
  const arm=()=>{
    accepted=$("#accept").checked;
    if(!known)return;
    primary(accepted?mode+" ▶":"Accept the terms",accepted?deploy:null);
  };
  $("#accept").onchange=arm;
  /* The guide comes on the line first, then speaks. */
  const photo=$(".photo");
  if(photo.classList.contains("tuning"))setTimeout(()=>{
    photo.classList.remove("tuning");$("#onair").textContent="Live";sfx("sfx-g4",.25);say("boot");
  },reduce.matches?0:1700);
  else say("boot");
  try{
    const {repair,resume,release,signed}=await call("inspect");
    mode=repair?"Repair":resume?"Resume":"Deploy";
    /* Only a kit cut from a release names one. Everything else stays a dev build. */
    if(release&&signed){
      $("#build").textContent="BattleLab "+release+" · x64";
      $$(".tele,.buildfact").forEach(el=>el.textContent="V"+release+" · Win64");
      $("#caution").hidden=true;
    }else if(release)$("#build").textContent="BattleLab "+release+" · unsigned development kit · x64";
    if(repair){
      $("#supplynote").textContent="Kept as installed · change it in Settings";
      $$("#supply .card").forEach(el=>{el.disabled=true;el.setAttribute("aria-checked",false)});
    }
    $("#found").lastChild.textContent=repair?"Existing installation found · repair keeps your data":resume?"Resuming after the Windows restart":"Ready for a fresh install";
    $("#found .led").className="led";
    if(repair)notice("Repair keeps the Linux runtime and your data. Exit BattleLab from the tray first.");
    known=true;arm();
  }catch(e){
    $("#found").lastChild.textContent="Unavailable";
    notice(text(e,"Setup could not contact Windows. Reopen with --plain."));
  }
}

/* ---------- 02 deploy ---------- */
const MODULES=[["W","Linux runtime · WSL2"],["B","BattleLab core"],["R","Relay controller"],["T","Windows app + tray"]];
const DEPLOY=`
<div class="headline">
  <div class="kicker" data-in><span class="slashes"></span>Objective 01 · Deploying</div>
  <h1 class="title" data-in="title">Building your <em>forward base</em></h1>
</div>
<div class="panel queue" data-in="left">
  <div class="phead"><span>Build queue</span><span id="count">0 / 4</span></div>
  <ol id="queue">${MODULES.map(([letter,name])=>`<li data-in><i>${letter}</i><div><h3>${name}</h3><span class="bar"></span></div><small>Queued</small></li>`).join("")}</ol>
  <p class="small">Keep this window open. The first boot installs the bundled Debian packages and may take a few minutes.</p>
</div>
<div class="panel plain scope" data-in="right">
  <div class="radar"><svg viewBox="-110 -110 220 220" aria-hidden="true"><g fill="none" stroke="currentColor"><circle r="100"/><circle r="76" opacity=".7"/><circle r="50" opacity=".6"/><circle r="25" opacity=".5"/><path d="M-106 0H106M0 -106V106" opacity=".5"/></g><rect x="-4" y="-4" width="8" height="8" fill="none" stroke="#e8e9ec"/></svg><span class="beam"></span><i class="blip a"></i><i class="blip b"></i><i class="blip c"></i></div>
  <div class="overall">
    <div class="phead bare"><span>Overall</span></div>
    <div class="big" id="overall">00<small> / 04</small></div>
    <div class="segments" id="segments">${"<i></i>".repeat(40)}</div>
    <dl class="intel">
      <dt>Stage</dt><dd id="stagename">preflight</dd>
      <dt>Scope</dt><dd>current user · HKCU</dd>
      <dt>Updates</dt><dd id="following"></dd>
      <dt>Elapsed</dt><dd id="elapsed">00:00</dd>
      <dt>Rollback</dt><dd id="rollback">armed · Esc</dd>
    </dl>
  </div>
</div>
<div class="panel plain log" data-in="right">
  <div class="phead"><span>Deployment log</span></div>
  <ol id="log"></ol>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>
</div>`;
let deployed=0,ticker=0;
function log(line,ok){
  const li=document.createElement("li"),t=document.createElement("time");
  t.textContent="["+stamp(performance.now()-deployed)+"]";
  li.append(t,document.createTextNode(line));if(ok)li.className="ok";
  $("#log")?.append(li);li.scrollIntoView({block:"nearest"});
}
const repairing=()=>mode==="Repair";
const ENTER=[
  ()=>log("Checking virtualization and WSL2"),
  ()=>{log(repairing()?"Existing runtime found · data kept":"Runtime imported for this Windows account",true);log(repairing()?"Leaving the runtime untouched":"Installing bundled packages · starting BattleLab")},
  ()=>{log(repairing()?"Runtime ownership confirmed":"BattleLab answers on its private socket · no TCP port",true);if(!repairing())log("Update channel saved · "+channel,true);log("Checking the relay controller")},
  ()=>{log("Relay controller ready · remote access unchanged",true);log("Installing the Windows app and tray")},
  ()=>log("Deployment committed",true),
];
function milestone(i){
  if(!$("#queue"))return;
  $$("#queue li").forEach((el,j)=>{
    el.className=i===j?"active":j<i?"done":"";
    el.lastChild.textContent=i===j?"Working":j<i?"Online":"Queued";
  });
  $$("#segments i").forEach((el,j)=>{el.className=j<i*10?"full":j<i*10+10?"live":""});
  $("#count").textContent=Math.min(i,4)+" / 4";
  $("#overall").firstChild.textContent="0"+Math.min(i,4);
  $("#stagename").textContent=(MODULES[i]||["","complete"])[1].toLowerCase();
  if(i>=3)$("#rollback").textContent="committed";
  ENTER[i]?.();
  if(i>0)sfx(i>3?"sfx-g3":"sfx-g5",i>3?.35:.22);
  // A repair starts the runtime last, so only its final screen may say that it is up.
  if(repairing())return;
  if(i===1)say("wsl");
  if(i===2)say("core");
}
window.milestone=milestone;
async function deploy(){
  show(1,"deploy",DEPLOY);
  deployed=performance.now();
  $("#following").textContent=repairing()?"kept as installed":channel==="main"?"main · development branch":"stable · verified releases";
  clearInterval(ticker);
  ticker=setInterval(()=>{const e=$("#elapsed");if(e)e.textContent=stamp(performance.now()-deployed)},500);
  try{
    const out=await call("deploy",{channel,accepted});
    committed=true;
    clearInterval(ticker);
    if(!out.healthy)return unhealthy();
    milestone(4);
    if(out.repair)ready(true);
    else remote();
  }catch(e){
    clearInterval(ticker);
    $$("#queue li.active").forEach(el=>{el.className="failed";el.lastChild.textContent="Stopped"});
    $$("#segments i.live").forEach(el=>el.className="");
    log(text(e,"Deployment stopped"));
    dialog({tone:"bad",kick:"Deployment stopped",t1:"Deployment",t2:"stopped",
      body:text(e,"Setup could not finish the deployment."),
      note:"Nothing was committed. Retry, or close setup and run it again later.",
      actions:[[mode==="Repair"?"Retry repair ▶":"Retry ▶",deploy],["Close setup",leave]]});
  }
}

/* The repaired app is in place but the kept runtime did not answer. Deploying again would only
   repeat that check, and so does setup: nothing is installed twice. */
function unhealthy(){
  log("BattleLab did not answer in WSL");
  $("#leave span").textContent="Close setup";
  dialog({tone:"bad",kick:"Runtime check",t1:"Runtime",t2:"not answering",
    body:"The app was repaired and your data was kept, but BattleLab did not answer in WSL.",
    note:"Check again in a moment. If it stays silent, restart Windows and open BattleLab.",
    actions:[["Check again ▶",async()=>{
      log("Checking the runtime again");
      try{
        const out=await call("deploy",{channel,accepted});
        if(!out.healthy)return unhealthy();
        milestone(4);ready(true);
      }catch(e){log(text(e,"The check could not run"));unhealthy()}
    }],["Close setup",leave]]});
}

/* ---------- 03 remote ---------- */
const CHECKS=["Relay agent registers this PC","Relay reachable · wss · 443","Viewer paired with this PC","End-to-end handshake through the relay","Health check through the encrypted tunnel"];
const STAGES=["registering","connecting","paired","secured","verified"];
const REMOTE=`
<div class="headline">
  <div class="kicker" data-in><span class="slashes"></span>Objective 02</div>
  <h1 class="title" data-in="title">Remote <em>access</em></h1>
</div>
<div class="panel choice" data-in="left">
  <div class="phead"><span>Remote access</span><span>Your choice · change it later in Settings</span></div>
  <div class="cards" role="radiogroup" aria-label="Remote access">
    <button class="card" id="on" role="radio" aria-checked="false"><b>On</b><span>Reach it from any browser, through the relay</span></button>
    <button class="card" id="offcard" role="radio" aria-checked="false"><b>Off</b><span>This PC only · no relay agent, no login</span></button>
  </div>
  <div id="detail"></div>
  <label class="check"><input id="startup" type="checkbox"><span class="box"></span>Start BattleLab with Windows</label>
</div>
<div class="panel plain relay" data-in="right">
  <div class="phead"><span>Relay check</span><span id="verdict">Waiting for your choice</span></div>
  <div id="relaybody"></div>
</div>
<div class="foot" data-in>
  <div id="notice" class="notice" role="status" aria-live="polite"></div>
  <button class="btn primary lg" id="go" disabled>Choose on or off</button>
</div>`;
const NODES=`
<div class="nodes">
  <div><i><svg viewBox="0 0 24 24"><path d="M4 5h16v11H4zM9 20h6M12 16v4" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></i><b>This PC</b><span>relay agent</span></div>
  <div><i><svg viewBox="0 0 24 24"><path d="M12 20V6M7 10l5-5 5 5M6 20h12" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></i><b>Relay · blind</b><span>ciphertext only</span></div>
  <div><i><svg viewBox="0 0 24 24"><path d="M7 3h10v18H7zM10.5 17.5h3" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></i><b>Any browser</b><span>you, remote</span></div>
</div>
<ol id="checks">${CHECKS.map((c,i)=>`<li><b>0${i+1}</b>${c}<small></small></li>`).join("")}</ol>`;
const FAILURES={
  relay_unreachable:["Relay","unreachable","This PC could not reach the relay. A firewall, a proxy or an offline connection may be blocking it."],
  timeout:["Relay check","timed out","The relay did not finish the check in time. The connection may be slow or blocked."],
  challenge:["Relay","refused","The relay did not accept the check request. Try again in a moment."],
  agent_offline:["Agent","offline","The relay agent on this PC has not registered with the relay yet. It may still be starting."],
  handshake:["Handshake","failed","The relay answered, but the encrypted handshake with this PC did not complete."],
  busy:["Console","busy","Another viewer is connected to this PC right now, so the check could not take its turn. Try again when it has disconnected."],
  health:["Tunnel","unhealthy","The encrypted tunnel opened, but BattleLab did not answer through it."],
};
function remote(){
  show(2,"remote",REMOTE);
  say("built");
  $("#startup").checked=startup;$("#startup").onchange=ev=>startup=ev.target.checked;
  $("#on").onclick=()=>guard(enable);
  $("#offcard").onclick=()=>guard(disable);
  skipped("Choose On or Off to continue");
}
function select(on){
  $("#on").setAttribute("aria-checked",on===true);
  $("#offcard").setAttribute("aria-checked",on===false);
}
function skipped(line){
  const p=document.createElement("p");p.className="skipped";p.textContent=line;
  $("#relaybody").replaceChildren(p);
}
function field(label,id){
  const row=document.createElement("div"),l=document.createElement("span"),v=document.createElement("code");
  row.className="field";l.textContent=label;v.id=id;row.append(l,v);return row;
}
async function enable(){
  if(login)return;
  select(true);primary("Creating login…");notice("");
  $("#verdict").textContent="Starting the relay agent…";
  try{login=await call("enable")}
  catch(e){
    select(null);primary("Choose on or off");$("#verdict").textContent="Waiting for your choice";
    throw e;
  }
  const note=document.createElement("p");
  note.textContent="Generated on this PC. The password is never sent to the relay. The relay only sees the console key and encrypted traffic. The full login is on the last step and in the tray menu. It works while BattleLab is running on this PC.";
  const key=field("Console key","name"),copykey=document.createElement("button");
  copykey.className="btn sm";copykey.textContent="Copy";
  copykey.onclick=async()=>{try{await navigator.clipboard.writeText(login.name);notice("Console key copied.")}catch{notice("Clipboard unavailable.")}};
  key.append(copykey);
  $("#detail").replaceChildren(key,field("Access password","dots"),note);
  $("#name").textContent=login.name;$("#dots").textContent="•".repeat(24);
  say("remote");
  check();
}
async function disable(){
  checking?.abort();
  const was=login;
  select(false);primary("Switching off…");
  try{await call("off")}
  catch(e){
    select(was?true:null);
    primary(was?"Run relay check ▶":"Choose on or off",was?async()=>{check()}:null);
    throw e;
  }
  login=null;
  const p=document.createElement("p");
  p.innerHTML="Nothing connects to the relay and no login is created. BattleLab runs on this PC only. Turn remote access on any time in <b>Settings → System → Remote access</b> or from the tray. The login is created then.";
  $("#detail").replaceChildren(p);
  $("#verdict").textContent="Skipped";
  skipped("Relay check skipped · remote access is off");
  say("remoteoff");
  primary("Continue ▶",async()=>ready(false));
}
/* Runs outside the native-call guard so Off and Esc stay available. */
async function check(){
  checking?.abort();
  const mine=checking=new AbortController(),began=performance.now();
  $("#relaybody").innerHTML=NODES;
  const rows=$$("#checks li");
  rows[0].className="live";
  $("#verdict").textContent="Checking…";
  primary("Checking…");
  try{
    await checkRelay(login,name=>{
      if(mine.signal.aborted)return;
      const at=STAGES.indexOf(name);
      rows.forEach((row,i)=>{
        if(i<=at&&row.className!=="done"){row.className="done";row.lastChild.textContent="✓ "+Math.round(performance.now()-began)+" ms"}
        else if(i===at+1)row.className="live";
      });
      $$(".nodes div").forEach((n,i)=>n.classList.toggle("lit",at>=[0,1,3][i]));
    },{signal:mine.signal});
    if(mine.signal.aborted)return;
    $("#verdict").textContent="Verified";$("#relaybody").classList.add("pass");
    say("verify");
    primary("Continue ▶",async()=>ready(false,true));
  }catch(err){
    if(mine.signal.aborted)return;
    rows.forEach(row=>{if(row.className==="live")row.className="failed"});
    $("#verdict").textContent="Failed";
    const [t1,t2,body]=FAILURES[err?.code]||["Relay check","failed","The relay check did not complete."];
    if(["relay_unreachable","timeout"].includes(err?.code))say("reject");
    else quiet(body+" BattleLab works on this PC either way.");
    primary("Run relay check ▶",async()=>{check()});
    dialog({tone:"bad",kick:"Relay check failed",t1,t2,body,
      note:"Your login is saved. BattleLab is installed and works on this PC either way.",
      actions:[["Retry ▶",async()=>{check()}],["Keep enabled",async()=>ready(false,false)],["Turn off",disable]]});
  }finally{if(checking===mine)checking=null}
}

/* ---------- 04 ready ---------- */
const CHOICES=`
<div class="choices" data-in>
  <label class="check"><input id="open" type="checkbox" checked><span class="box"></span>Open BattleLab now</label>
  <label class="check"><input id="startup" type="checkbox"><span class="box"></span>Start with Windows</label>
  <label class="check"><input id="shortcut" type="checkbox" checked><span class="box"></span>Desktop shortcut</label>
</div>
<div id="notice" class="notice" role="status" aria-live="polite"></div>
<div class="actions" data-in><button class="btn primary lg" id="go"></button></div>`;
const row=(label,id,button)=>`<div class="field" data-in><span>${label}</span><code id="${id}"></code><button class="btn sm" id="${button}">Copy</button></div>`;
const LOGIN=`
<div class="panel login" data-in>
  <div class="phead"><span>Your remote login</span><span id="reach"></span></div>
  ${row("Open","url","copyurl")}${row("Console key","key","copykey")}<div class="field" data-in><span>Access password</span><code id="password"></code><span class="pair"><button class="btn sm" id="copypass">Copy</button><button class="btn sm" id="show">Hide</button></span></div>
  <div class="tools" data-in><button class="btn sm" id="copyall">Copy all</button><button class="btn sm" id="print">Print</button><span>tray → Remote access → Show login</span></div>
  <p class="small" data-in>This login works while BattleLab is running on this PC. If the connect page says the box was not found, start BattleLab from the Start menu or the tray and try again.</p>
  <p class="warn" data-in>The access password gives <b>full control of BattleLab on this PC</b>, including its Linux runtime, agents and projects. It is <b>contained</b> there, with no Windows drives and no Windows programs unless you add a folder in Settings. Keep it like a password. Rotate it or switch remote access off from the tray at any time.</p>
</div>`;
const LOCAL=`
<div class="panel plain local" data-in>
  <div class="phead"><span>Remote access</span><span><i class="led idle"></i>Off</span></div>
  <p class="strong">BattleLab runs on this PC only. Nothing connects to the relay.</p>
  <p>Turn it on any time in <b>Settings → System → Remote access</b> or from the tray. Your remote login is created then and shown there.</p>
</div>`;
const REPAIRED=`
<div class="panel plain local" data-in>
  <div class="phead"><span>Repair complete</span><span><i class="led"></i>Data kept</span></div>
  <p class="strong">Your runtime, projects and login were preserved.</p>
  <p>Remote access is exactly as you left it. Change it in <b>Settings → System → Remote access</b> or from the tray.</p>
</div>`;
/* Groups are spacing only. Selecting the field copies the password without spaces. */
function grouped(el,value){
  el.replaceChildren(...(value.match(/.{1,4}/g)||[]).map(part=>{const s=document.createElement("span");s.textContent=part;return s}));
}
function ready(repair,verified=false){
  show(3,"ready"+(login?" withlogin":""),`
<div class="mark" data-in="mark"><span class="ring"></span>${MARK}</div>
<div class="fin">
  <div class="kicker" data-in><span class="slashes"></span>${repair?"Repair complete":"Objective complete · 3 / 3"}</div>
  <h1 class="title" data-in="title">Base <em>operational</em></h1>
  ${repair?REPAIRED:login?LOGIN:LOCAL}${CHOICES}
</div>`);
  sfx("sting",.6);
  setTimeout(()=>say(repair?"built":login?"ready":"readyoff"),900);
  $("#startup").checked=startup;
  if(login){
    let hidden=false;
    const secret=()=>hidden?$("#password").textContent="•".repeat(24):grouped($("#password"),login.password);
    const copy=async(value,done,sensitive)=>{
      try{await navigator.clipboard.writeText(value);if(sensitive)await call("copied");notice(done)}
      catch{notice("Clipboard unavailable.")}
    };
    $("#reach").textContent=verified?"Reachable · relay check passed":"Relay check not passed yet";
    $("#reach").className=verified?"good":"pending";
    $("#url").textContent=CONNECT;$("#key").textContent=login.name;secret();
    $("#show").textContent="Hide";
    $("#show").onclick=()=>{hidden=!hidden;secret();$("#show").textContent=hidden?"Show":"Hide"};
    $("#copyurl").onclick=()=>copy("https://"+CONNECT,"Address copied.");
    $("#copykey").onclick=()=>copy(login.name,"Console key copied.");
    $("#copypass").onclick=()=>copy(login.password,"Access password copied. Cleared in 60 seconds or when setup closes.",true);
    $("#copyall").onclick=()=>copy("https://"+CONNECT+"\nConsole key   "+login.name+"\nAccess password   "+login.password,"Login copied. Cleared in 60 seconds or when setup closes.",true);
    $("#print").onclick=()=>{const was=hidden;hidden=false;secret();window.print();hidden=was;secret()};
  }
  const label=()=>primary($("#open").checked?"Launch ▶":"Finish ▶",()=>call("finish",{open:$("#open").checked,startup:$("#startup").checked,shortcut:$("#shortcut").checked}));
  $("#open").onchange=label;label();
}

/* ---------- 00 uplink: a theatrical opening, nothing is contacted ---------- */
const LINK=[
  [0,"Field kit powered","s1"],[450,"Display and audio online",""],
  [950,"Beacon A · lock","s2"],[1450,"Beacon B · lock","s3"],[1950,"Beacon C · lock","s4"],
  [2700,"HQ mainframe · handshake","s5"],[3500,"Channel CH-07 · open","s6"],[4200,"Gen. Ileana Lupu · on the line",""],
];
function uplink(){
  const link=$("#link");
  return new Promise(done=>{
    if(reduce.matches){link.remove();return done()}
    const timers=[];let over=false;
    const end=()=>{
      if(over)return;over=true;
      timers.forEach(clearTimeout);removeEventListener("keydown",skip,true);
      link.classList.add("open");sfx("sfx-g2",.3);
      setTimeout(()=>{link.remove();done()},520);
    };
    const skip=ev=>{if(!["m","M","F11","Escape"].includes(ev.key)){ev.preventDefault();ev.stopPropagation();end()}};
    addEventListener("keydown",skip,true);link.onpointerdown=end;
    LINK.forEach(([at,line,cls],i)=>timers.push(setTimeout(()=>{
      if(cls)link.classList.add(cls);
      const li=document.createElement("li"),b=document.createElement("b");
      b.textContent="ok";li.append(line,b);$("#lklog").append(li);
      $("#lkbar").style.transform="scaleX("+(i+1)/LINK.length+")";
      if(cls&&cls!=="s1")sfx(cls==="s5"?"sfx-g3":"sfx-g1",cls==="s5"?.3:.25);
    },at+350)));
    timers.push(setTimeout(end,5400));
  });
}
/* ---------- ambient dust ---------- */
(function dust(){
  const c=$("#dust"),g=c.getContext("2d");
  const motes=Array.from({length:46},()=>({x:Math.random(),y:Math.random(),r:.6+Math.random()*1.8,v:.006+Math.random()*.02,p:Math.random()*6.3}));
  let last=0;
  function frame(now){
    requestAnimationFrame(frame);
    if(reduce.matches||document.hidden||now-last<33)return;
    const dt=Math.min(.1,(now-last)/1000);last=now;
    if(c.width!==innerWidth||c.height!==innerHeight){c.width=innerWidth;c.height=innerHeight}
    g.clearRect(0,0,c.width,c.height);
    for(const m of motes){
      m.y-=m.v*dt;m.x+=Math.sin(now/2400+m.p)*.0004;
      if(m.y<-.02){m.y=1.02;m.x=Math.random()}
      g.globalAlpha=.12+.3*Math.abs(Math.sin(now/1300+m.p));
      g.fillStyle="#ffb000";g.fillRect(m.x*c.width,m.y*c.height,m.r,m.r);
    }
  }
  requestAnimationFrame(frame);
})();
uplink().then(()=>{
  document.body.className="boot";
  $(".photo").classList.add("tuning");$("#onair").textContent="Linking";
  start();
});
