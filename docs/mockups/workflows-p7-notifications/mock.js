// Builds one board from the query string. Static data only; nothing is fetched.
//
// Markers the render script reads:
//   data-hit   an interactive hit box (link, button, field, or the label that wraps a checkbox)
//   data-icon  with data-hit: an icon-only control (must also be 44 px wide on a phone)
//   data-aa    text whose contrast is measured against its computed background
//   data-clip  text that must not be clipped or leave its data-box
//   data-box   the container data-clip text has to stay inside
(function () {
  "use strict";
  var q = new URLSearchParams(location.search);
  var board = q.get("board") || "bell";
  var theme = q.get("theme") === "light" ? "light" : "dark";
  var part = q.get("part") || "";
  var state = q.get("state") || "a";
  document.documentElement.setAttribute("data-theme", theme);

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  // Lucide outlines (24 px grid, 2 px stroke), inlined.
  var PATHS = {
    workflow:
      '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
    mission:
      '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>',
    session: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
    automation:
      '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
    hq: '<circle cx="12" cy="12" r="2"/><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/>',
    arrow: '<path d="M5 12h14"/><path d="m12 5 7 7-7 7"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  };
  function icon(name, size) {
    return (
      '<svg width="' + size + '" height="' + size +
      '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      PATHS[name] + "</svg>"
    );
  }

  // ---------------------------------------------------------------- board 1: the bell
  var ROWS = [
    { unread: 1, title: "Price watch run", reason: "Asks you a question",
      src: { kind: "workflow", name: "Watch a price", link: 1 }, eng: "claude", age: "2m", open: 1 },
    { unread: 1, title: "Workflow failed: Keep a report up to date",
      reason: "failed: the session could not start (no agent signed in)",
      src: { kind: "workflow", name: "Keep a report up to date", link: 1 }, age: "14m", open: 1 },
    { unread: 1, title: "Workflow paused: Keep a report up to date",
      reason: "Paused after 3 failed runs in a row. Resume it on its page.",
      src: { kind: "workflow", name: "Keep a report up to date" }, age: "9m", open: 1 },
    { unread: 1, title: "Workflow run stopped: Watch a price",
      reason: "Stopped after 30 minutes, its time limit. The session and its files are kept.",
      src: { kind: "workflow", name: "Watch a price" }, age: "1h", open: 1 },
    { title: "Workflow finished: Watch a price",
      reason: "Its run reported a result. Open the workflow to read it.",
      src: { kind: "workflow", name: "Watch a price" }, age: "3h", open: 1 },
    { unread: 1, title: "Importer: tests fail after the schema change", reason: "mission supervisor",
      src: { kind: "mission", name: "Ship the importer", link: 1 }, proj: "importer", eng: "codex",
      age: "5m", open: 1 },
    { title: "Refactor the billing module", reason: "Waiting for your approval",
      src: { kind: "session" }, proj: "billing", eng: "claude", age: "22m", open: 1 },
    { title: "Automation failed: Nightly sync", reason: "failed: exit 2",
      src: { kind: "automation", name: "Nightly sync" }, age: "6h", open: 1 },
    { title: "HQ answered", reason: "Which sessions are waiting?", src: { kind: "hq" }, age: "1d",
      open: 1 },
    { title: "Workflow failed: Old report", reason: "failed: timed out",
      src: { kind: "workflow", name: "Old report", gone: 1 }, age: "2d" },
  ];
  function chip(s) {
    var inner =
      icon(s.kind, 13) +
      '<span class="srcKind">' + esc(s.kind) + "</span>" +
      (s.name ? '<span class="srcName">' + esc(s.name) + "</span>" : "") +
      (s.gone ? '<span class="nj-stamp">removed</span>' : "");
    if (s.link)
      return '<a class="src srcLink" href="#" data-hit data-aa data-clip>' + inner + "</a>";
    return '<span class="src' + (s.gone ? " srcGone" : "") + '" data-aa data-clip>' + inner + "</span>";
  }
  function row(r) {
    return (
      '<li class="row' + (r.unread ? " unread" : "") + '" data-box>' +
      '<button type="button" class="rowX" data-hit data-icon aria-label="Dismiss: ' + esc(r.title) + '">' +
      icon("x", 16) + "</button>" +
      '<div class="title" data-aa data-clip>' + esc(r.title) + "</div>" +
      '<div class="reason" data-aa data-clip>' + esc(r.reason) + "</div>" +
      '<div class="foot">' +
      chip(r.src) +
      (r.proj ? '<span class="proj" data-aa data-clip>' + esc(r.proj) + "</span>" : "") +
      (r.eng ? '<span class="eng" data-aa data-clip>' + esc(r.eng) + "</span>" : "") +
      '<span class="age" data-aa data-clip>' + esc(r.age) + "</span>" +
      (r.open
        ? '<a class="open" href="#" data-hit data-aa data-clip>Open' + icon("arrow", 15) + "</a>"
        : "") +
      "</div></li>"
    );
  }
  function panel(rows) {
    return (
      '<div class="panel"><div class="head"><div class="headTop">' +
      '<span class="heading" data-aa>Notifications</span>' +
      '<span class="count" data-aa><span class="countDot"></span>5 unread</span>' +
      '<button type="button" class="closeBtn" data-hit data-icon aria-label="Close">' + icon("x", 18) +
      "</button></div>" +
      '<div class="toolbar"><button type="button" class="ghost" data-hit data-aa>Mark all read</button>' +
      '<button type="button" class="ghost" data-hit data-aa>Clear all</button></div></div>' +
      '<ul class="list">' + rows.map(row).join("") + "</ul></div>"
    );
  }
  function bell() {
    var a = '<div class="col"><p class="colLabel" data-aa>Rows 1 to 5: workflow runs</p>' +
      panel(ROWS.slice(0, 5)) + "</div>";
    var b = '<div class="col"><p class="colLabel" data-aa>Rows 6 to 10: every other source</p>' +
      panel(ROWS.slice(5)) + "</div>";
    return (
      head(
        "Bell: every row names its source",
        "The shipped bell panel with one addition: a source chip, first in each row's foot. It is a link " +
          "(amber hairline) only when the source has its own page and Open goes somewhere else. The page " +
          "behind the panel is dimmed.",
      ) +
      '<div class="cols">' + (part === "1" ? a : part === "2" ? b : a + b) + "</div>"
    );
  }

  // ---------------------------------------------------------------- board 2: device push
  var PUSH = [
    ["A session needs you", "Refactor the billing module", "Session · billing"],
    ["A workflow run's session asks", "Price watch run", "Workflow · Watch a price"],
    ["A workflow failed", "Workflow failed: Keep a report up to date", "Workflow · Keep a report up to date"],
    ["A workflow run was stopped", "Workflow run stopped: Watch a price", "Workflow · Watch a price"],
    ["A mission escalates", "Importer: tests fail after the schema change", "Mission · Ship the importer"],
  ];
  function push() {
    return (
      head(
        "Device notification: the body line names the source",
        "What a phone or desktop shows for a push. The title is unchanged; the body line is the source's " +
          "kind and name.",
      ) +
      '<div class="pushGrid">' +
      PUSH.map(function (p) {
        return (
          '<div><p class="osWhat" data-aa>' + esc(p[0]) + "</p>" +
          '<div class="device" data-box><p class="deviceLabel" data-aa>Device notification (illustration)</p>' +
          '<div class="osCard"><span class="osIcon">B</span>' +
          '<div class="osApp"><span data-aa>BattleLab</span><span data-aa>now</span></div>' +
          '<div class="osTitle" data-aa data-clip>' + esc(p[1]) + "</div>" +
          '<div class="osBody" data-aa data-clip>' + esc(p[2]) + "</div></div></div></div>"
        );
      }).join("") +
      "</div>" +
      '<p class="caption" data-aa>A workflow run that finishes sends no push. It leaves one quiet row in the bell.</p>'
    );
  }

  // ---------------------------------------------------------------- board 3: forwarded copy
  var BEFORE =
    "BattleLab · 3 events\n" +
    "• Asks you a question — https://battlelab.example/s/claude/7f3a…\n" +
    "• Automation failed — https://battlelab.example/mission/automations/a81c\n" +
    "• Mission escalation — https://battlelab.example/s/codex/22b9…";
  var AFTER = [
    "BattleLab · 3 events\n• Asks you a question",
    " · Workflow Watch a price",
    " — https://battlelab.example/s/claude/7f3a…\n• Workflow failed",
    " · Keep a report up to date",
    " — https://battlelab.example/mission/automations/a81c\n• Mission escalation",
    " · Mission Ship the importer",
    " — https://battlelab.example/s/codex/22b9…",
  ];
  function bubble(label, html) {
    return (
      '<div class="col"><p class="colLabel" data-aa>' + label + "</p>" +
      '<div class="chat" data-box><p class="chatHead"><span data-aa>BattleLab bot · private chat</span>' +
      "<span data-aa>Messenger (illustration)</span></p>" +
      '<pre class="bubble" data-aa data-clip>' + html + "</pre>" +
      '<p class="bubbleBy" data-aa>09:41</p></div></div>'
    );
  }
  function copy() {
    var after = AFTER.map(function (t, i) {
      return i % 2 ? "<b>" + esc(t) + "</b>" : esc(t);
    }).join("");
    return (
      head(
        "Forwarded copy: each line names its source",
        "The plain text sent to the messenger destination that already exists. The added words are " +
          "marked here; the message itself is plain text.",
      ) +
      '<div class="cols">' + bubble("Before", esc(BEFORE)) + bubble("After", after) + "</div>" +
      '<p class="caption" data-aa>Same private destination as today. A session is named by its kind only; ' +
      "its title is never sent.</p>"
    );
  }

  // ---------------------------------------------------------------- board 4: rooms (design only)
  function check(label, checked, cls) {
    return (
      '<label class="aiToggle' + (cls ? " " + cls : "") + '" data-hit><input type="checkbox"' +
      (checked ? " checked" : "") + " /><span data-aa data-clip>" + esc(label) + "</span></label>"
    );
  }
  function choice(name, title, text, opt) {
    opt = opt || {};
    return (
      '<label class="choice' + (opt.on ? " on" : "") + (opt.off ? " off" : "") + '" data-hit>' +
      '<input type="radio" name="' + name + '"' + (opt.on ? " checked" : "") + (opt.off ? " disabled" : "") + " />" +
      '<span class="' + (opt.room ? "roomName" : "choiceTitle") + '" data-aa data-clip>' + esc(title) + "</span>" +
      '<span class="choiceText" data-aa data-clip>' + esc(text) + "</span></label>"
    );
  }
  var WHAT = ["Needs you", "Mission escalations", "Workflow and automation failures"];
  function rooms() {
    var roomOn = state === "b";
    var sendTo =
      '<fieldset class="notifySet"><legend class="subhead" data-aa>Send to</legend>' +
      choice("to", "Only me", "A private chat with just you and the bot. As today.", { on: !roomOn }) +
      (state === "c"
        ? choice("to", "A room",
            "Not available yet: sending to a room waits for the operator's approval on the issue.",
            { off: 1 })
        : choice("to", "A room", "Everyone in the room can read these notifications.", { on: roomOn })) +
      "</fieldset>";
    var body;
    if (roomOn) {
      body =
        '<fieldset class="notifySet"><legend class="subhead" data-aa>Rooms the bot is in</legend>' +
        choice("room", "#ops:matrix.example", "6 members · not encrypted", { on: 1, room: 1 }) +
        choice("room", "#releases:matrix.example", "14 members · not encrypted", { room: 1 }) +
        choice("room", "#family:matrix.example", "3 members · encrypted, cannot be used", { off: 1, room: 1 }) +
        "</fieldset>" +
        '<fieldset class="notifySet"><legend class="subhead" data-aa>What is sent</legend>' +
        WHAT.map(function (w) { return check(w, true); }).join("") +
        "</fieldset>" +
        '<p class="callout" data-aa data-clip>A copy sent to a room carries what happened, the source\'s kind ' +
        "and name, and a link. It never carries a session's title, an agent's words or HQ's line.</p>" +
        check("6 people in #ops:matrix.example will read these notifications", true, "confirmLine") +
        '<div class="actions"><button type="button" class="primary" data-hit data-aa>Send to this room</button></div>';
    } else {
      body =
        '<div class="notifyRow"><label for="dest" data-aa>Your private chat</label>' +
        '<select id="dest" class="field" data-hit data-aa><option>Operator · room</option></select></div>' +
        '<p class="hint" data-aa data-clip>Matrix room “Operator”: just the bot and @operator:matrix.example. ' +
        "If anyone else joins, nothing more is sent.</p>" +
        '<fieldset class="notifySet"><legend class="subhead" data-aa>Which notifications</legend>' +
        WHAT.map(function (w) { return check(w, true); }).join("") +
        "</fieldset>" +
        '<div class="actions"><button type="button" class="primary" data-hit data-aa>Save notifications</button></div>';
    }
    var names = { a: "default, Only me selected", b: "A room selected", c: "A room not available" };
    return (
      head(
        "Matrix connection: send notifications to a room",
        "Settings, the notify panel of a Matrix connection, with a new Send to choice. State (" + state +
          "): " + names[state] + ".",
      ) +
      '<p class="banner" data-aa>Design only. Not built in this phase.</p>' +
      '<div class="settingsCard" data-box><p class="cardHead"><span data-aa>Matrix · ops bot</span>' +
      '<span class="nj-stamp" data-aa>connected</span></p>' +
      '<div class="read"><p class="subhead" data-aa>Notifications</p>' +
      '<p class="hint" data-aa data-clip>Send a short copy of BattleLab’s notifications to Matrix. The bell ' +
      "and your device notifications don’t change.</p>" +
      check("Send notifications here", true) +
      sendTo + body + "</div></div>"
    );
  }

  function head(title, sub) {
    return '<h1 class="boardHead" data-aa>' + esc(title) + '</h1><p class="boardSub" data-aa>' + esc(sub) + "</p>";
  }
  var boards = { bell: bell, push: push, copy: copy, rooms: rooms };
  document.getElementById("stage").innerHTML = (boards[board] || bell)();
})();
