const I = {
  needs: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  limit: '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  shared: '<path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/>',
  mission: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>',
  automation: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  hq: '<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
  system: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  auto: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  go: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
};
function svg(name, size) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${I[name]}</svg>`;
}
const TYPES = {
  needs_you: ["needs", "Needs you"],
  limit: ["limit", "Usage limit"],
  shared: ["shared", "Shared"],
  mission: ["mission", "Mission"],
  automation: ["automation", "Automation"],
  hq: ["hq", "HQ"],
  system: ["system", "System"],
  auto_sent: ["auto", "Sent for you"],
};
const ROWS = [
  { p: "act", t: "needs_you", title: "Plan and update the company blog", reason: "The agent asks you to decide", meta: ["Session", "Infrastructure docs"], eng: "CCA", age: "1h", unread: true, hq: "Gen. Mori: the blog session waits on one decision before it updates the blog engine." },
  { p: "act", t: "shared", focus: true, title: "Release checklist review", reason: "A shared session waits for a decision you may give", meta: ["Instance", "battlelab-2"], eng: "", age: "5m", unread: true },
  { p: "problem", t: "limit", title: "Claude: 5-hour limit used up (100%)", reason: "Account work · resets 14:00", meta: ["BattleLab", ""], eng: "CC", age: "12m", unread: true },
  { p: "problem", t: "automation", title: "Workflow failed: Nightly triage", reason: "3 runs failed in a row — paused", meta: ["Workflow", "Nightly triage"], eng: "", age: "40m", unread: true },
  { p: "act", t: "mission", title: "Mission asks you: Ship docs v2", reason: "review: the plan’s rework rounds are used", meta: ["Mission", "Ship docs v2"], eng: "", age: "2h", unread: false },
  { p: "info", t: "shared", title: "Partner release prep", reason: "A paired instance shared a session with you", meta: ["Instance", "lab-east"], eng: "", age: "3h", unread: false },
  { p: "info", t: "hq", title: "HQ task finished", reason: "Summarise yesterday’s merged PRs", meta: ["HQ", ""], eng: "", age: "5h", unread: false },
  { p: "info", t: "auto_sent", title: "Continue: Plane BattleLab white-label edition", reason: "Sent automatically by mission control, without review", meta: ["Mission", "White-label"], eng: "", age: "6h", unread: false },
];
const PRIO = { act: "Act now", problem: "Problem", info: "Info" };
function row(r, i) {
  const [icon, label] = TYPES[r.t];
  const src = `<span class="src">${r.meta[0]}${r.meta[1] ? ` <b>${r.meta[1]}</b>` : ""}</span>`;
  const out = `<li class="row p-${r.p} ${r.unread ? "unread" : ""}">
    <div class="top"><span class="type">${svg(icon, 13)}<span>${label}</span></span>${r.p !== "info" ? `<span class="prio">${PRIO[r.p]}</span>` : ""}<span class="sep">·</span>${src}<span class="age">${r.unread ? '<i class="dot"></i>' : ""}${r.age}</span></div>
    <button class="x" aria-label="Dismiss">${svg("x", 16)}</button>
    <a class="main ${r.focus ? "focus" : ""}" href="#"><span class="title">${r.title}</span><span class="bot"><span class="reason">${r.reason}</span>${r.eng ? `<span class="eng">${r.eng}</span>` : ""}</span><span class="go">${svg("go", 16)}</span></a>
  </li>`;
  const hq = r.hq ? `<li class="hqline"><a href="#">${svg("hq", 12)}<span>${r.hq}</span><span class="inhq">HQ ${svg("go", 12)}</span></a></li>` : "";
  return out + hq;
}
function panel(o = {}) {
  let rows = o.rows || ROWS;
  const f = o.filter || "all";
  const shown = f === "all" ? rows : rows.filter((r) => r.p === f);
  const n = (p) => rows.filter((r) => r.p === p).length;
  const unread = rows.filter((r) => r.unread).length;
  const chip = (k, l) => `<button class="chip ${k === f ? "on" : ""} ${k !== "all" ? "f-" + k : ""}">${k !== "all" ? '<i class="sw"></i>' : ""}${l} <b>${k === "all" ? rows.length : n(k)}</b></button>`;
  const filtered = f !== "all";
  const tools = !shown.length ? "" : o.armed
    ? `<span class="confirm">Clear ${filtered ? shown.length + " shown" : "all"}?</span><button class="yes">Yes</button><button>Cancel</button>`
    : `<button>${filtered ? "Read shown" : "Read all"}</button><button>${filtered ? "Clear shown" : "Clear all"}</button>`;
  const body = shown.length
    ? `<ul class="list">${shown.map(row).join("")}</ul>`
    : `<p class="empty">Nothing at this priority. <a href="#">Show all ${rows.length}</a></p>`;
  return `<section class="panel ${o.mobile ? "mobile" : ""}">
    <header class="head">
      <div class="headTop"><span class="heading">Notifications</span><span class="count"><i class="dot"></i>${unread} unread</span>${o.mobile ? `<button class="close" aria-label="Close">${svg("x", 20)}</button>` : ""}</div>
      <div class="toolbar">${tools}</div>
      <div class="filters">${chip("all", "All")}${chip("act", "Act now")}${chip("problem", "Problems")}${chip("info", "Info")}</div>
    </header>
    ${body}
    <a class="foot" href="#">All notifications ${svg("go", 14)}</a>
  </section>`;
}

const LONG = [
  { p: "act", t: "needs_you", title: "Migrate the reporting service to the new storage backend and rewrite its export jobs", reason: "Waiting for your approval to run a command that changes files outside the project", meta: ["Workflow", "Weekly dependency refresh for every service in the monorepo"], eng: "CCA", age: "2m", unread: true },
  { p: "problem", t: "limit", title: "Codex: weekly limit used up (100%)", reason: "Account second-login · resets Monday 09:00", meta: ["BattleLab", ""], eng: "CX", age: "9m", unread: true },
];
const LEGEND = () => Object.entries(TYPES).map(([k,[i,l]]) => `<tr><td><span class="type">${svg(i,13)} ${l}</span></td><td>${{
 needs_you:"An agent waits for your choice, approval, answer or a look (every needs-you kind, an agent's own report, an orchestrator decision)",
 limit:"An agent's plan or token quota is used up (Problem) or nearly (Info)",
 shared:"A paired instance waits for a decision, suggests a message or asks for access (Act now); shared, changed, ended or left a share, or wrote a note (Info)",
 mission:"A mission asks you or its supervisor escalates (Act now); a step could not start (Problem)",
 automation:"A run failed, paused, stopped or lost a delivery (Problem); finished or a delivery waits (Info)",
 hq:"A session asks to call you back (Act now); an HQ task finished (Info)",
 system:"An agent update failed; a catalog or feed alert (Problem)",
 auto_sent:"Mission control sent a message automatically, without review (Info)"}[k]}</td></tr>`).join("");
