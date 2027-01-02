# HQ

**Ask is now HQ** (#1525): the same sidebar and conversations under a new name, now with a face.

**HQ** answers questions about your work from the transcripts and missions this install can already
see. The **HQ** section opens [HQ's page](#the-hq-page), which is BattleLab's home: `/`, the logo and the
installed app open it. Its menu (the chevron beside **HQ** in the top bar; on a
phone, the entries under **HQ** in the section button's **Go to** sheet) also opens **Missions**, **Notifications**,
[**Projects**](/guide/projects#project-administration-hq-projects) and the
[**Dashboard**](/guide/dashboard). Each
view is its own page with its own header; there is no button row inside HQ to switch between them.
The speech-bubble icon beside the notification bell (labelled **HQ**) opens the conversation sidebar
from any page. The [Dashboard](/guide/dashboard)'s
**primary HQ contact** card opens the same sidebar. **Enter** sends; **Shift+Enter** starts a new
line. Who answers is your [HQ contact](#hq-contacts).

The sessions that are not in a mission are covered on the Dashboard by two lists: **Recent work**, a
short chronological account of what you did, and **Needs you**, only the sessions that are waiting
on you. Both are described below.

**Needs you** lists only sessions waiting on you. Sessions that are just working or finished
appear in Recent work and the Dashboard's tiles, never in Needs you. That is the point of the list:
it's a worklist, not a second sidebar.

## Recent work

A timeline of what you did over the last **1, 2 or 3 days** (default 1, "throughout the day"),
oldest first. The page shows the latest **4** entries. **Show more** opens the whole window by day,
where you can filter by agent and project and expand any entry (▸) to that session's own recap.

- The entries are written by one bounded call to your AI endpoint over the window's per-session
  recaps (at most **40** sessions and **24,000** characters in, **60** entries of **240**
  characters out). Every entry is checked on the way back: it must name a session that was in the
  input and a time inside the window, or it is dropped. Nothing is repaired.
- The result is cached and only rewritten when its inputs change, so an unchanged window costs
  nothing.
- With **no AI endpoint**, the section still works: it lists your sessions' last activity locally
  and says so.
- The window picker (**1 day | 2 | 3**) is shared with Needs you and is saved as your preference.
  A window whose read fails says so; it never shows the previous window's entries as its own.

## Needs you

The sessions no mission holds that need you, **newest first**, filterable by **agent** and
**project**. A session is here when its AI review says it needs you, or when it holds a decision
you can still act on. That decision is listed whatever the window, because a decision you can
still settle never disappears from the one place that settles it. Sessions a mission holds are
not listed: their decisions belong to that mission's console.

Each row names the **kind** of stop, read from the session's screen and never taken from a model:
**Choice** (a numbered menu), **Approval** (a yes/no or permission prompt), **Question**, or
**Needs a look**. When there is something to settle, the row offers exactly one button that says
what it does: *Approve · Keep the retry* (the option's label, or *Approve · option 2* when the
label is long), or *Approve · send* for a text answer. A bare question offers no button, only
details. An escalation stopped at a menu lists its options in the details instead of guessing one.

The list refreshes every **30 seconds** and after anything you do. A failed read is its own
state (*Couldn't read sessions*, with **Retry**) and is never drawn as "Nothing needs you".

### Details (ⓘ)

The ⓘ on a row opens the details, **read without attaching** to the session, so opening them never
takes over its terminal:

- **Last words**: the end of what the agent said.
- **On screen now**: the live screen.
- **What approving does**: the exact bytes that would be sent, and the rule that they are sent
  only if the screen still shows this question.
- For a text decision, **the suggested message, editable**. Edited text (up to **4,000**
  characters) has control characters stripped and surrounding whitespace trimmed before it is sent,
  and is recorded as yours: the ledger keeps both the suggestion and what was sent. An edit that
  comes out identical to the suggestion counts as unedited. An unedited approve sends the
  suggestion exactly.

If the session moved on in the meantime, **nothing is sent**. The dialog marks the old screen as
out of date and offers no decision until it has read the current one.

### Dismiss

**Dismiss** rejects the pending decision and hides the session while its screen stays the same.
The moment the screen changes, it can need you again. A dismissal is kept for **7 days**.

## The HQ page

BattleLab opens on HQ's **own page**, at `/hq`, with a calm start view:

- **A greeting** by the display name you set in
  [Settings → Profile](/guide/settings#profile-profile), beside your HQ contact.
- **One field** to ask HQ something or tell it what to do. Under it are the paperclip for files, the
  **model** your question goes to (it opens the setting) and **Call**. When you send, the field moves
  to the bottom and the conversation takes the page.
- **What needs you**, when something does: at most three rows, HQ's own open questions first.
  **Review** opens the details, **Answer** opens HQ's question, and **See all** opens the
  [Dashboard](/guide/dashboard). Nothing is approved from this page.
- **Things to try asking HQ.** Picking one puts it in the field.
- **How much quota each agent has left**, in one line at the bottom. An agent below 25% stands out
  and, on a wide screen, says when it resets.

A part with nothing to say isn't shown. If what needs you can't be read, the page says so and offers
**Retry**. While HQ has no AI model, the page offers **Set up HQ** and **Start a session** in place of
the field.

**Your conversations** are in a sidebar on the left, closed until you open it: newest first, with a
search box over their titles. This device remembers whether you left it open. A dot on its button
means HQ has an update you haven't seen. **New conversation** (**+**) goes back to the start view.
Conversations have the same answers, cards and FOLLOWING block as HQ's sidebar on the other pages.

Each conversation has its **own address**, `/hq/c/…`, so you can bookmark it, reload it, or open it
from a link you shared somewhere else. Opened while signed out, it takes you through the normal
sign-in (and your two-factor code) and then straight to that conversation. A link to a
conversation that was deleted, or that never existed, says **This conversation isn't here**.

- **From the sidebar:** the **⤢** button (*Open as page*) opens the conversation you are in as a
  page and closes the sidebar. From an empty thread it opens the page itself. It waits while you
  have an unsent question or a file staged (*Send or clear your draft first*), so nothing is lost.
- **One place at a time:** on the HQ page the sidebar stays closed, and the corner HQ icon takes you
  to the page's question box instead. If the sidebar was still answering in the conversation you
  opened, the page shows that answer coming in and lets you ask the next question once it has
  settled.
- **On a phone** the page starts on the same start view. The **list button** in the top bar opens
  your conversations in a drawer, and **‹** in a conversation goes back to the start view.
- Old `/ask` links open the HQ page on a new conversation.

## Notifications {#notifications}

**HQ → Notifications** (`/hq/d`) is every notification in one list, newest first, with HQ's
**dispatch** lines (below) placed at the head of the events they cover. It replaces the separate
Dispatches list: each event appears once.

- **The rows are the bell's rows**, with the same facts and actions: project, agent, age, **Open**,
  and ✕ to dismiss (a dismiss deletes the row, as in the bell). Each row says its type and priority
  the same way: see [Reading a row](/guide/notifications#reading-a-row).
- **Filters:** All · Unread · Needs you · Escalations · Automations, each with its count. The unread
  count is the bell's; it also shows on **Notifications** in the HQ menu.
- **Mark all read** marks the bell's rows read. **Clear all** asks first (in place, there is no
  undo) and clears the **bell's rows only**: HQ's lines stay. Opening the view refreshes the list
  but never marks anything read.
- **No longer in the bell.** An event HQ wrote about whose bell row is gone (dismissed, cleared,
  retracted, or pushed out of the bell's last 200) is still listed under HQ's line, from what HQ
  kept of it, marked *No longer in the bell*, with its **Open**. It is never unread, and Mark all
  read and Clear all don't touch it.
- If the notifications can't be read, the view says **Couldn't read the notifications** with
  **Retry**, never "nothing needs you". If HQ's lines can't be read, every row still shows,
  ungrouped. *Recent decisions* stays a closed section at the bottom.

## Dispatches {#dispatches}

HQ writes **one short line about each notification**, as your [HQ contact](#hq-contacts), so the
bell says what happened in a voice and not only in fixed text. It covers three kinds of event: a
session that **needs you**, a **mission escalation**, and an **automation failure**.

- **The notification comes first, unchanged.** The bell row and its push go out exactly as before;
  HQ writes afterwards, in the background. If your AI endpoint fails or isn't set up, the row
  simply keeps its fixed text and no line is written.
- **Several events at once are one dispatch.** Events within **60 seconds** (at most **10**) are
  written about together, in one line, so a burst costs one model call.
- **Only facts the app already knows are sent:** the kind of event, the project folder, the agent,
  how long ago, and the mission or automation's own name. Never a notification's text, a session's
  content or a run's reason. The line is at most **240** characters; a longer, empty or refused
  answer writes nothing, and a line that looks like a credential is withheld.
- **In the bell**, the rows one line covers sit together, and the line follows them **once**,
  on one line that starts with who wrote it (*Gen. Okafor:*), with **HQ →** to those events in
  [Notifications](#notifications). The row's **Open** goes where it always did, and **All
  notifications →** at the foot of the bell opens the whole list.
- **In HQ → Notifications**, the line heads its events, signed by the contact. Each dispatch has
  its own address, `/hq/d/…` (pushes and connector messages link there); opened from a link, the
  view scrolls to it and marks it **LINKED**. A dispatch that was pruned, or a link HQ didn't make,
  says **This dispatch isn't here**.
- Dispatches are **read only**: to talk about one, ask in a conversation. They are kept for up to
  **30 days**, and at most **2,000** are kept, whichever limit comes first. Written dispatches stay
  readable while HQ isn't set up.

## The sidebar

Its header is your contact's looping **portrait**, then **HQ** with the contact's name under it,
and a second row with the **conversation switcher**, **🗑** (Delete this conversation), **+** (New
conversation) and **✕** (close HQ). With the contact **Off** there is no portrait and the header is
one row: HQ, the switcher, **🗑**, **+** and **✕**. The portrait loops only in the **Full** motion
mode, while the sidebar is open and the tab is visible; it pauses on its frame while the tab is
hidden or after ten minutes without input. It is still in **Reduced** and **Off** (no video is
loaded at all), and so is a loop that fails to load. Motion is set in
[Settings → Appearance → Interface](/guide/settings) and follows the device until you choose.

On a wide screen it sits beside the page, so you can keep working while it answers. **Escape**
closes it (while HQ is working on an answer, Escape stops that answer instead; press it again to
close), and so does the icon that opened it. On a phone or a window 800px wide or less it covers
the page; tap outside it or ✕ to close it. Opening a session or a mission from an answer closes it
there and leaves it open on a wide screen. A `/hq` link, or an old `/ask` one, opens
[HQ's page](#the-hq-page).

- **HQ works until it has an answer, or until you stop it.** There is no limit on how many
  things it may look up for one question. If it starts going in circles — several rounds in a
  row that turn up nothing new — it is told so, and soon after it answers with what it found and
  what it could not find. While it works, one row shows what it is doing
  (*Searching your sessions and missions…*, *Reading a session's status…*), how many steps it
  has taken and for how long. Open the row to see every step: what it was, what it was about,
  what came back (*12 matches*, *refused: unknown key*) and how long it took; the step running
  now is marked. The row stays above the answer afterwards as *23 steps · 1 m 48 s* and opens
  to the same list, on every device and after a reload. It shows what HQ looked up and counted,
  never the contents it read.
- **Stop** sits beside **Send** while HQ works (a small red square); **Esc** does the same from
  the keyboard (when no dialog is open). HQ finishes a message it is already sending, then stops: the turn
  reads *Stopped after 9 steps* with the steps it took and no answer, and under it *Stopped by
  you. Nothing was sent.* If a message did go out it is in the list, and if HQ could not confirm
  whether one arrived the line says so. You can keep typing while HQ works, and "continue" in
  your next message picks the stopped question up again.
- **Commands HQ ran stay out of the way.** They sit above the answer, closed: each is one line with
  the command and how it ended, and several finished ones share one line such as *12 commands*. Open a
  line to see the folder, the full command and its output. A command that waits for your OK stays
  under the answer, open, with its buttons, and a running one keeps its **Stop**.
- **A busy AI endpoint is waited for.** When your endpoint answers that it is at its limit (too many
  requests at once, or its tokens for the minute), HQ waits and asks again instead of failing your
  question. The row says *AI busy · waiting…* or *AI token limit · waiting…*, and **Stop** ends the
  wait. Nothing HQ already did is done again. After two minutes HQ gives up and says which limit it
  was and what it had done by then. A used-up quota is said at once, because waiting doesn't help.
- **Ask the next thing while HQ works.** Send stays available: a question sent while another
  is running in the same conversation is **queued** and runs next, in order. It shows as your
  own message with a dashed edge and **Queued · Withdraw** under it, and the line under the box
  reads *Queued behind the running question*. Up to three can wait; then Send is disabled and
  the line reads *Queue full — withdraw one or wait*. **Withdraw** takes a queued question
  back before it runs. **Stop** stops only the running question; the next queued one then
  starts. A queued question does not survive a restart of BattleLab: it reads *Not started —
  the server restarted* with **Re-send**.
- **Tasks: what HQ is working on, from anywhere.** While any question runs, waits in a queue
  or is parked on a question for you, a small mark with a count appears in the top bar, left of
  the HQ icon (with a **?** when HQ is waiting for your answer). It opens the **Tasks** list:
  each running question with what it is doing, its steps and time and a **Stop**; each queued
  one with **Withdraw**; a question HQ asked you with **Answer →**; and the recent ones
  (*Answered*, *Stopped*, *Withdrawn*, *Could not answer*) with **Open →**. **Stop all** stops
  every running question and withdraws every queued one, in every conversation. The same list
  heads the conversation list on the HQ page and, while there is something to act on, the
  sidebar. It shows the first line of each question and the conversation's name, never an
  answer.
- **You are told when an answer lands and you were elsewhere.** If a question finishes, stops,
  fails or ends on a question for you and its conversation has not shown that outcome within a
  few seconds, the bell gets one row: *HQ answered*, *HQ has a question*, *HQ stopped* or *HQ
  could not answer*, with the conversation's name and **Open**. It goes away once you have
  seen the answer. It never contains the answer itself.
- A question that runs for a very long time keeps its first 200 lookups one by one and counts
  the rest (*… and 1,240 more lookups*, by kind). Everything HQ sent, staged or remembered is
  always listed. On a very long question HQ lets go of its oldest lookups to make room for new
  ones; if the question still outgrows what the model can hold, HQ says so and you can ask for
  a smaller step.
- HQ can look up a session's live state and screen, your missions and their objectives, your
  projects and your agents to answer.
- HQ can tell you **how your agents' usage looks** ("how is my Claude usage?"), using what each
  agent itself last reported, the same figures as Settings → Agents. It says what kind of figure
  it is (a real quota with its reset time, a token count against the limit you set, your own
  counter, or *not measured*, which is never 0 %), how long ago it was checked, and when a
  figure is stale or the last check failed. It never asks the agents itself; **Ask the agents** in
  Settings → Agents does that.
- HQ can tell you **what your fleet is doing**: how many sessions each agent has needing you,
  running, recently active or idle, and how many missions are in each state. If part of that
  couldn't be read just now, it says so instead of reporting zero. It also knows **why an agent
  can't start** (for example not installed, or removed).
- HQ can **read your settings** for usage alerts, agents, automation, AI review on or off,
  Pulse and appearance, and point you to where each is changed. It can never read your
  passwords, keys, the AI endpoint's address or model, template values, forge credentials, or
  any folder path.
- When it needs a detail, HQ **asks you back**: one question with a few answers to tap, and
  sometimes a box for your own words. You can also just send a new message instead.
- HQ **sends a message** to a session no mission holds when you tell it to ("tell the rebase
  session to run the tests", "nudge every stuck session"). It works for terminal and API sessions
  alike, working or idle, with no tap, up to 10 per turn.
  - A working API session gets the text queued behind its running turn, and behind an approval or
    question it is waiting on; the text never answers those.
  - A working terminal agent gets the text typed into its input as it works. What it does with
    typed input mid-turn depends on the agent: most queue it for after the turn.
  - A card in the conversation shows the exact text and what happened to it. *Delivered* means the
    session accepted the text, not that the agent acted on it.
- Ask HQ to **stop or interrupt** a session ("stop the rebase session", "interrupt it and tell it
  to run the tests instead"). HQ stops the running turn first, then sends your text; with no text
  it only stops it, and the card says so. An API session's running turn is stopped directly. A
  terminal agent gets its interrupt key (Esc for Claude Code, Codex, opencode, Gemini CLI and
  Copilot CLI). For an agent whose interrupt key BattleLab doesn't know, HQ says it can't stop it.
  If the stop doesn't take, the text isn't sent.
- What HQ never does when sending or stopping:
  - type into a permission prompt or a menu on a terminal's screen (checked again right before
    the first keystroke);
  - type into a plain shell;
  - send text that looks like a secret;
  - add a second message while another is being delivered into the same session.

  A suggestion waiting for you in Needs you is replaced by HQ's message. Sending needs Session
  assistance on (Suggest or YOLO) in Settings; Off stops it. A mission's sessions are messaged
  from that mission's own console.
- HQ can **propose a new session** ("start a Claude session on api to rebase onto main"). The
  card shows the project, the agent, the kind of session and the brief, the agent's first message,
  exactly as it will be sent. Nothing starts until you tap **Start API session in …** or
  **Start terminal session in …**.
  - **API sessions by default.** HQ starts an agent's API client when it is ready on this machine,
    and a terminal session only when you ask for one ("start it in a terminal"). If you name no
    agent, HQ uses your default agent from the new-session form without asking.
  - **Model and effort.** Name them ("start Codex on GPT-6.3-Astra with high reasoning") and the
    card shows a **Model** row, for example *gpt-6.3-astra · high effort*; the session starts on
    exactly that. HQ picks from the models the agent lists, as on the new-session form. If you
    name none, the card starts where the new-session form would: the project's own model and
    effort when the project's agent is the one starting (see
    [Session defaults](/guide/projects#session-defaults)), else your defaults for that API
    client. A model the agent no longer offers is not used, and neither is a level the model no
    longer lists. Ask for "the agent's own default" to start without either. A terminal session
    takes a model but no effort level. If the agent no longer offers the model when you tap,
    nothing starts and the card says why.
  - **The agent** is the one you name. If you name none, HQ uses the project's own agent, else your
    default agent. If the project's agent can't start right now, HQ says so.
  - **Permission bypass** follows your setting: the project's own, else your default for new
    sessions. A session HQ starts by itself gets the same setting, and HQ says when it had to
    start one that asks. On a card it is a switch, for every agent that can skip prompts; *On*
    means the agent runs commands and edits files without asking you
    first. What the card shows when you tap is what the session gets.
  - If that default changed after the card appeared, the card asks you to check the switch and
    tap again, and nothing starts.
  - The card then shows *Starting*, and *Started* with **Open** once the agent has the session and
    received the brief. *Started* is not the work done.
  - If the launch can't be confirmed, the card says *Not confirmed*: check your sessions. HQ never
    tries it again.
  - If the project, its folder, the agent or Session assistance changed since the card appeared,
    it says *Out of date* and starts nothing.
  - Starting needs Session assistance on (Suggest or YOLO).
- HQ can **change sessions and projects for you**. Ask in your own words, for example "archive the
  docs session", "rename the API session to release notes", "archive everything older than a
  week", "create a project called web" or "delete the scratch project". HQ shows a card with
  what will happen, and nothing happens until you tap the card's button.
  - **Sessions:** archive, unarchive and close (an API session's worker stops; a terminal
    session closes by archiving). Also rename, tag, colour, favourite, move to a project,
    **Review now**, exclude from or include in AI review and automation, and archive every
    session idle for more than some days.
  - **Projects:** create, rename, colour, archive and unarchive (with their sessions), delete
    (its sessions are kept), make it the default for new sessions, add or release a folder,
    pick its default folder, and sort sessions into projects.
  - **You pick folders, on the card**, never HQ. **New folder** on that card creates the folder
    straight away, as it does in the New project wizard, and it stays even if you dismiss the
    card.
  - The card's stamp says what kind of change it is: *Reversible*, *Can't be undone* (the button
    is red and the card says what is lost) or *External* (it reaches outside BattleLab, such as
    your AI endpoint).
  - The card then shows the outcome: *Done*, *Partly done* (for example "12 archived; 2 could
    not be"), *Failed* with the reason, or *Out of date* if what the card showed changed before
    you tapped (nothing ran). *Interrupted* means BattleLab restarted while it ran: check the
    target; HQ never tries it again.
  - Each change runs exactly as the same button in BattleLab would, with your own sign-in, so HQ
    can never do more than you can from the page.
  - Some things HQ never does, even if you ask: passwords, two-factor and keys; editing prompts;
    switching on more autonomy (switching it off is fine); approving
    another pending decision for you; installing plugins.
- HQ **does a request with several parts in one go**, in the order you gave. "Create the project
  Rentals, a Forgejo repo in it, then a playbook" is one request: HQ does each part, or puts up a
  card for each part that waits for you. When a part needs a project you still have to confirm, HQ
  carries on with the rest by itself once the project exists.
  - If you dismiss that card or it fails, HQ doesn't carry on by itself. Tell it what to do instead.
  - Typing "Confirm" while no card is waiting confirms nothing, and HQ says that.
  - Older conversations still show their **Steps** card. It is a record: nothing on it continues.
- HQ **proposes specialists**: "set up a specialist that writes our release notes", "let six
  Code Reviewers run at once", "archive the QA Runner". Each is a card you tap; see
  [Specialists](/guide/specialists#ask-hq-for-one). When HQ writes a playbook that needs
  specialists you don't have yet, it proposes them too, one card each. The playbook's card lists the specialists it relies on:
  **Exists**, **Proposed** or **Missing**. Saving the playbook creates no specialist.
- **See a playbook of HQ's before you save it.** **Show on the canvas** on its card opens the editor
  with HQ's change marked. With a playbook open, HQ also sees what you haven't saved, and can add what
  starts it. See [Let HQ draft or change it](/guide/playbooks#let-hq-draft-or-change-it).
- HQ **plans every mission**. **New mission** (Missions, the rail, the Dashboard's **New** menu)
  opens HQ on a fresh conversation; HQ asks for the goal and the project. **Plan with HQ** on a
  draft that has no plan opens HQ bound to that draft. HQ answers with a mission card: the project, the
  flow it applies — a procedure deployed in the project that fits, or one HQ writes for this
  mission when none does — and every step with who does it (an agent step's skills and **minimum
  grade**; approvals are your steps). Confirming it creates the draft with its plan, or, opened
  from an existing draft, plans **that** draft (*Apply to this mission*: no second mission is
  created). HQ then proposes the team. It can never approve a plan or start a step: those stay
  your taps on the mission.
- HQ **follows** the sessions it started (up to 10 per conversation). When one finishes its turn or
  starts needing you, a short line appears in the conversation, at the point in time it happened,
  with **Open** and **Unfollow**. When a followed session is archived, HQ stops following it and
  says so.
  - A dot on the HQ icon (and a mark in the conversation list) means there's an update you
    haven't seen; it clears once that conversation is on screen.
  - These lines are written by BattleLab itself, not by the AI, and they never send a
    notification: the bell and push stay as they are.
- When HQ hands work to sessions in one message (sessions it starts, messages it sends them), you
  get **one report** for that batch instead of hearing back session by session. Once every one of
  them has finished or is waiting for you, HQ posts it as **one plain message** in the
  conversation, after the message that handed the work out. There is nothing to tap:
  - a short note on where things stand (*Of the 3 sessions I handed work to, 2 are done and 1 has
    a question for you.*), then one line per session saying where it is and quoting **its own
    words**: what it reported to HQ when it finished, or else the start of its reply to that work.
    These are the session's words, not HQ's, and the message labels them *its own words,
    unchecked*. Each line has **Open** to go to the session.
  - each **question** still open, in plain words, with the session's options and the one it
    recommends, if any. To answer, just **reply in the conversation** (*Now*, or *tell Mieterliste
    to wait until the end of the month*). HQ passes your answer on to that session, and asks you
    if it can't tell which question you mean. The question also stays in **Needs you**.
  - if a session is still working an hour after the batch began, the report comes anyway and
    lists it as *still working*; that session is reported in a second message when it is done.
  - if HQ waited for the sessions and already told you the result in its answer, no report
    repeats it.
  - Like the follow lines, the report is written by BattleLab, not by the AI, and sends no
    notification of its own.
  - On your next message HQ is told which sessions were reported and in which state, and it is
    told the open questions word for word, marked as the sessions' own words, so it can pass
    your answer on. Reading them counts as reading a session's output, as when HQ collects a
    session's reply.
- An answer that names a session needing you carries the same *Needs you* marker and ⓘ as the
  list, whatever the list's filter.

Conversations are **kept** on your BattleLab server. Closing the sidebar, moving to another page,
reloading the app or losing the connection never stops a question: its answer lands in the
conversation. HQ opens on an **empty** conversation; the switcher opens an earlier one, and **+**
(New conversation) goes back to an empty one. **🗑** deletes the conversation on screen after you
confirm: its questions, answers and cards go, and it stops following its sessions. Sessions it
started and messages already sent stay. HQ won't delete a conversation it is still answering in,
or one with a session still starting; it tells you, and you can try again once that settles. HQ
keeps the last **50** conversations for **30 days**. What it
stores is your questions and its answers — never the screens or transcripts it read to answer —
and a secret saved in your Library is stored as `[secret]`. Ask HQ for a login it can find in your
files or sessions and it shows it to you. You can also ask it to reset a password or make a login
(*reset my Nextcloud password and send me the new one here*): it does that with a command, where your
user can reach the system and your [Authority setting](#authority) lets it run commands, and writes
the new password in its answer. It stays in that conversation until you delete it, and goes to your
AI provider like everything HQ writes. A push or a messenger copy never carries text that looks
like a password.

## Hints in an empty conversation

An empty HQ conversation shows **Try asking HQ**: three example questions under the greeting, so you
meet what HQ can do while you use it. One is always a question the [manual](#ask-hq-how-battlelab-works)
answers; the other two come from different areas (sessions, missions, starting work, memory, the
Library, artifacts, usage, automations, the map).

- **Something new each time.** Each time an empty conversation opens (the sidebar opening, the HQ
  page, **New conversation**) you get the three you have seen least recently. The manual hint goes
  through every manual question before one comes back. **↻ Other ideas** shows the next three at
  once.
- **A tap never sends.** It puts the question in the box and focuses it; edit it or press **Send**.
  The keyboard works too: Tab to a hint, then Enter or Space.
- **HQ's own ideas come first on home.** With [Looks for ways to help](#looks-for-ways-to-help) on,
  HQ can leave up to three suggestions there, each with the reason. The list then reads **HQ
  suggests**, and examples fill what is left of three.
- **Your draft wins.** While the box holds text or a staged file, the hints are greyed out and say
  "Clear your draft to use a hint." They never overwrite what you typed.
- Which hints you have seen is remembered in this browser only; nothing is sent. Without an AI
  endpoint there are no hints, because asking can't work yet.

## Ask HQ how BattleLab works

HQ can explain BattleLab itself: how a feature works, where a setting lives, how to set
something up. It looks the answer up in **this manual, the copy installed with your BattleLab**, so what it tells you matches the version you are running, even when the
website already describes a newer one. It needs no network for this.

- The answer **cites the page** and links it here, on docs.battlelabos.com. The link opens the
  public manual, which follows the newest release. The text HQ quoted is your version's.
- When the manual doesn't cover the question, HQ **says so**, rather than answering from memory.
  A page that only shares a few words with the question doesn't count as an answer.
- HQ reads at most five sections per search and 6,000 characters per section read.

With an endpoint that **can't use tools**, [question routing](#question-routing) sends a
question about BattleLab to the manual: HQ searches it, reads the best three sections (12,000
characters at most) and answers from them in one request, with the pages listed under the
answer. If nothing matches, it says the manual doesn't cover it without asking the model. With
question routing **off**, an endpoint without tools searches your sessions for every message
and doesn't consult the manual.

**In a renamed white-label install** HQ answers from the brand's own manual instead: the Markdown
pages in the brand pack's `docs/` folder. Its links go to the brand's docs site (`links.docs`),
or nowhere when the brand names none, and its "not covered" reply points there too. A renamed
install whose pack has no `docs/` has no manual, so HQ says it can't look the question up;
BattleLab's manual describes BattleLab. The pack's pages are read on HQ's first manual question,
not at start, and a pack manual over 500 pages or 6 MB is refused whole. [Settings →
About](/guide/settings) shows which manual is in use.

## Import a skill from a repository

Paste a link to a public git repository and ask HQ to import a skill from it, for example
*"Import the pdf-forms skill from https://github.com/acme/agent-skills"*. A link to a folder on
the forge's web page (`…/tree/main/skills/pdf-forms`) works too. No connector is needed.

1. BattleLab reads the repository at its latest commit and HQ tells you which commit it read and
   which skills it found (each folder with a `SKILL.md`: its name, what it does, how many files and
   how large).
2. For the skill you named, HQ puts a card on screen: the source (`host/owner/repo @ commit ·
   folder/`), every file with its size, and each file's full text. Scripts are marked, and a note
   above **Save skill** reminds you that agents will read these instructions.
3. **Save skill** stores exactly those files as a new skill in Library → Skills. A later change to
   the repository changes nothing you saved; nothing is ever fetched again.

Some things to know:

- Only a link **you typed** in that message is read. HQ never follows a link it found somewhere
  else, such as in a file it read.
- Only public `https` repositories. A private repository, or an `ssh` link, goes through a
  [connector](#connectors).
- A repository larger than 32 MB, or one that takes longer than a minute to read, is refused.
- A skill the Library can't store gets a **Refused** card instead: it lists what was read and why
  (a binary file, a file over 128 KB, a symbolic link, more than 64 files). Nothing is saved.
- With several skills in one repository, HQ asks which ones you want, and makes one card each.
- The saved skill shows **From a repository (unverified)** with the link and commit. Unlike a
  gallery copy it is not verified, and BattleLab never offers updates for it.

## Workflows {#workflows}

HQ can read the [workflow gallery](/guide/workflows) and set up one item from it:

- *"Set up a price watch for the RTX 5080, every morning at 9"*: HQ picks the item that fits,
  fills in your words as its answers and shows a card.
- *"Every Monday morning, prepare the reviewed research brief in my Market project"*: for an
  item that runs missions, HQ names one of the projects that have its playbook deployed. Each
  mission then waits for your approval before any agent starts.

The card is the setup form's own confirmation. It shows the answers HQ filled in, **What this
sets up** (the automation, the prompt template, a specialist and its skill where the item has
them, each marked new or yours already) and **What it will do**, in the same lines the setup form
shows. With [HQ does it](#authority) HQ sets the item up itself, also in a turn it started
[on its own](#on-its-own), and the card shows what it set up. In Advanced, nothing is set up
until you confirm the card, whatever the class settings say. A call can't confirm it by voice. A
card that is out of date sets nothing up and says so. Tapping twice sets up one automation, not
two.

Afterwards the card links to the automation. There is no workflow to change from then on: ask HQ
to change the automation, its prompt template or its specialist, as for any other.

- **Undo**: a setup HQ did itself has **Undo** on its card. It deletes the automation and the
  prompt template that setup made, as long as both are as HQ left them. Runs it already made,
  and the project, folder, specialist and skills, stay. Once you have edited, switched off or
  paused the automation, or edited its prompt template, Undo says so and deletes nothing: delete
  it on its page if you want it gone.
- **Set up by HQ**: Settings → AI → **HQ** → On its own lists every automation HQ set up from the
  gallery itself, with its state and a link to its page. Your own setups are not listed.

HQ sees only the gallery here: the items, their questions and what each still needs. Once it has
read text a session, a file or a connector wrote, a gallery card in the same conversation carries
a **Check the answers** note.

When no item fits what you describe, HQ says so and names the ones there are. It can't write a
new gallery item, but it can prepare an [automation](/guide/automations) with you instead. An
item that still needs something (an agent that can start unattended, a deployed playbook) gets no
card: HQ says what is missing.

## Showing it on screen

Ask HQ to show you something and the screen follows, typed or on a call: "pull up the api-rebase
session", "open it in the map", "show me the release mission", "open the artifact the docs
session published", "go to the automations", "open Settings, Security". HQ can open a session
(full screen, or as a window in the session map), a mission, an artifact's page in the
Library, this conversation as a page, any section of the app, and it can focus, minimise, close
or arrange the map's windows.

Under the answer a line says what happened on **this** device:

- **Shown: api-rebase · in the map** — it opened here. **Open** takes you back to it.
- **Shown: api-rebase · full screen (the map is full)**, or **(the map can't host a window
  here)** on a phone or a small window — a map window was asked for and the session opened full
  screen instead.
- **Shown: 2 of 4 sessions · in the map (the map is full)** with **Asked to show: 2 more
  sessions** — the map had room for some. **Open** on the second line opens the rest as windows
  once there is room, otherwise the first of them full screen.
- **Not opened: you have unsaved changes on this page** — the page asked before leaving, as it
  does for any link, and you stayed.
- **Asked to show: api-rebase · in the map** — what you see after a reload, on another device or
  in another tab. It only says what was asked; nothing is opened again. **Open** opens it.

Only the device you asked from moves, and only once. HQ changes what the screen shows and nothing
else: it cannot open anything outside the app, and showing a session never types into it. On a
phone HQ's drawer closes when something opens, as it does when you tap a link in an answer.

## Sharing files

A question can carry **files** (#1707) — a screenshot of the failing page, a log tail, a photo of
an error on a rack screen. **Attach** (the paperclip) takes any file, several at once; on a phone its
picker also offers taking a photo with the camera. Cancelling the picker does nothing and says
nothing. **Pasting** works too: paste a screenshot, a copied image or a file copied in your file
manager into the field (Ctrl/⌘+V) and it becomes a file, exactly like one you picked. Text copied
from Word, Excel or a spreadsheet pastes as text, not as a picture of it.

- **All types are welcome.** Images (png, jpeg, gif, webp) render **inline** in the conversation.
  Plain text — including SVG, which is only ever shown **as text** — is **viewable** (a bounded,
  scrollable excerpt) and downloadable. Everything else (PDF, zip, docx, binaries) is shareable as
  a **Download** card. Up to **4** files of **10 MB** each per message, **32 MB** per conversation.
- **What HQ sees.** An image shared with a question is **shown to the model** (#1779), so "what do
  you see?" works, as long as the model behind Settings → AI can read images. It is shown with
  the question it was shared with, up to **5 MB** per image and **12 MB** per question. Later
  questions only know the image existed; it is not sent again. A text file's contents are quoted
  in as a bounded excerpt, so "what does this log say?" works. Of a longer file (over about
  32,000 characters) HQ gets the start with the question and reads the rest itself, a part at a
  time, also in later questions of the same conversation. Secrets saved in your
  Library are replaced by `[secret]` before the model sees the text.
- **When the model cannot see it.** If the endpoint refuses images, HQ asks again without the
  image and remembers that this model refused, so later questions skip the refused attempt. A
  larger image is never sent. In both cases the model is told the image was **not shown**: only
  its name and size reach it, and it says so instead of guessing. An endpoint that silently drops
  images cannot be detected, so pick a vision-capable model if you share screenshots.
- **Images are not scrubbed.** The pixels go to your configured AI endpoint as they are, the same
  place text excerpts go. Nothing reads the image for passwords or tokens, so don't share a
  screenshot of a secret you would not paste.
- **Send waits.** While a file is uploading — or one failed and is still listed — Send and Enter
  do nothing. A failure keeps its own named row until you remove it; removing it is what lets the
  rest send. Nothing is ever sent on its own.
- **Fallbacks.** An image that cannot decode keeps its **Download**. A file that is gone (the
  conversation was deleted meanwhile) shows its name and *gone*, with no Download to offer.
- **What is kept.** Shared files live with their conversation on your BattleLab server and are
  removed with it — the same **30 days** / **50 conversations** retention as the chat itself, and
  the same Delete. A file staged but never sent is cleaned up after **24 hours**. Nothing is ever
  uploaded anywhere else, except what the model is shown, which goes to your configured AI
  endpoint.
- **Handing files to a session** (#2572). When HQ starts an API session or sends one a message,
  it can pass along files from **the message you are sending now** ("file these in the rental
  project"). The card lists every file it hands over (name, kind, size) before anything starts or
  is sent. On Start or Confirm, the session gets its own **copies**: pictures arrive inline, as when
  you attach them to an API session yourself, and other files arrive as paths the agent reads. The
  originals stay in this chat. Files can't go along in these cases:
  - **Secret files.** A file shared as a secret is never handed over. Store it in the Library
    instead.
  - **Terminal sessions.** Files go to API sessions only. A terminal start or message with files
    is refused, not sent without them.
  - **Earlier messages.** Only files from the current message can go along.

  If a file is gone by the time you tap (the chat was deleted, say), the card fails, names that
  file, and **nothing** is started or sent. A batch is never handed over half. A message that
  carries files counts as untrusted input, so under your Authority setting HQ asks first. It acts
  at once only where you let it act after untrusted input.
- **Without naming a project** (#2728). Send the files and say nothing about where they go: HQ
  picks the project from what each project says it handles (**What HQ sends here** on the
  project's General tab, see [Projects](/guide/projects#what-hq-sends-here)). It passes on only
  what clearly fits. When it can't tell, it asks you once in plain words, naming the projects.
  Write back which one ("the rental house"): the files go along with your answer, and HQ won't
  ask about that kind of item again.

## HQ hands work out {#hands-work-out}

HQ behaves like a manager (#2737). Project work goes to sessions, not into HQ's own answer; HQ
itself does only quick things, like one lookup or one answer.

- **Each independent item gets its own session, at the same time.** HQ starts an API session per
  item in the project it belongs to (see [Sharing files](#sharing-files) for how it picks the
  project), or sends the next step to a session it already drives there. Under your Authority
  setting each start or send is a card you confirm, or something HQ does at once.
- **It gives them your skills.** When a skill in your library fits the work, HQ hands it to the
  session it starts ([Skills](/guide/skills)).
- **It keeps the list.** HQ can look up every session it drives from this conversation, from
  earlier questions too. For each one it sees its project, whether the session is working (and for how
  many minutes), idle, waiting for an answer or unreadable, and the state of the session's
  report on its current job. It sees no titles and no words. To read what a session said, HQ
  opens its result, and that counts as untrusted text.
- **It chases a stuck session once.** A session that went idle without reporting its job done
  gets one message asking for the result. HQ tells you about a session that has been working
  for a long time, and stops it only when you ask. A session waiting for an answer is yours to
  answer: HQ never answers it for you.
- **It reports once.** HQ's answer has one line per item: what happened, and what needs you.
  For work that is still running, it says so once. The results then come back in the
  conversation as [one report for the batch](#the-sidebar), and HQ doesn't report a finished
  item again.

## HQ contacts

Your **HQ contact** is the General who answers in HQ: the portrait in the header and on the
Dashboard, the name on each answer, and the person who answers. Pick one in
[Settings](/guide/settings) → AI → HQ → **Contact**, a
gallery of cards: **Random** first, then the thirteen contacts, then **Off**. Arrow keys move
through the gallery and select; it is one Tab stop. The choice is saved on the server, so it
follows you to every device.

| Contact | Region | Who they are |
|---|---|---|
| General Hana Seo | Asia | An operations planner who sees a problem as a circuit; briefs in order, closes on one quiet line. |
| General Kenji Mori | Asia | An engineer turned tactician who sees positions, not pieces; says little and means all of it. |
| General Claire Vidal | Europe | A translator turned intelligence chief; separates what she knows from what she suspects, with dry understatement. |
| General Lukas Brandt | Europe | A railway engineer's son who ran maintenance depots; figures before adjectives, a schedule is a promise. |
| General Irina Volkova | Russia | A former mountain-rescue pilot; composed, economical, a joke so dry you might miss it. |
| General Dmitri Sokolov | Russia | Forty years from sergeant to academy head; a big voice, a deadpan face, "Excellent. HQ is pleased." |
| General Jessica Hale | US | The briefing officer who keeps a tired room awake; names every real win, never dresses up a loss. |
| General Jack Harlan | US | A ranch kid who fixes things first; easy swagger, plain one-liners, "Let's roll." |
| General Amara Okafor | Africa | A field medic who came to run a field hospital's logistics; warm, firm, always names the next step. |
| General Kwame Mensah | Africa | A military historian between commands; unhurried, sees how the pieces connect, a wry remark. |
| General Valentina Cruz | South America | A logistician from a Pacific port city; readiness over brilliance, bad news early, urgent only when it is. |
| General Mateo Ríos | South America | A former liaison officer; relaxed and charming, never glib about bad news. |
| General Ileana Lupu | Romania | *The outlaw*: walked out of a command, came back for the Commander alone; sardonic, secretly devoted. |

- **Random** (the default) is *a new contact every day*: a fixed 13-day cycle, so every contact
  comes up once in 13 days and never on two days running. The day is the **UTC** day, so it is
  the same contact on every device and on the server (the one who signs HQ's
  [dispatches](#dispatches)), whatever the timezone; it changes at midnight UTC.
- **Off** shows no portrait, and HQ answers as plain **HQ**.
- **Each General is a person, not a costume.** They have their own history, convictions and way of
  speaking, and they bring their own judgement. Facts, the tools HQ uses, what it proposes and what
  it reports happened are the same whoever answers: a General never invents events, people or
  results, and never mixes their own past into your work. Each character is a prompt you can edit
  in Settings → AI → Prompts, under **HQ contacts**.
- **Each answer is labelled with who gave it**: the contact's name and a small portrait at the head
  of the answer. The speaker is stored with the answer, so earlier answers keep their name after
  you switch. Answers with the contact Off, from a contact that no longer exists, or from before
  HQ read **HQ**. If your AI endpoint refuses tool calls and HQ falls back to a plain search, the
  answer still carries the contact's name but not their character. An answer HQ gives without
  searching (see [Question routing](#question-routing)) speaks in the contact's character.
- **You can switch contact mid-conversation.** The new General reads the earlier answers as
  someone else's, with the name of whoever gave them, and answers under their own name.
- Only the chosen contact's loop is downloaded, and the installed app doesn't keep the loops for
  offline use.

## Connectors

HQ can also use your other services. The forge connectors are **Forgejo** (and Gitea or
Codeberg, which speak the same API) and **GitHub**, and there is a storage connector for **Nextcloud** files and a **Mailbox** connector for mail. Through a forge, HQ can search your repositories, issues and
pull requests, read an issue or PR with its recent comments (a very long thread is read without
its comments, and HQ says so), check a commit's CI status, and read text files at a commit. An issue or PR comes with the link to its page on that
forge, so HQ can give it to you. When you ask, it also
[opens issues and pull requests, comments on, changes and closes them, and merges](#forge-writing).
It deletes nothing.

Set one up in **Settings → AI → HQ → Connectors**. You use your own account: create a personal
access token in Forgejo under *Settings → Applications* with `read:user`, `read:issue` and `read:repository`
(the test reads the token's own account, which needs `read:user`). With `write:issue` instead of
`read:issue`, HQ can also open, comment on and change issues. With `write:repository` instead of
`read:repository`, it can also open and merge pull requests. Then:

1. **Add Forgejo** from the list of available connectors.
2. Enter its **address** (for example `https://git.example.com`) and the **access token**, then
   **Save and test**. The test signs in and names the account the token belongs to.
3. Tick **Let HQ read and write through this connector**. Untick it to stop HQ at once, even in the
   middle of an answer.

A Forgejo or GitHub connector is also what **mission checks** read through (is a PR open, are its
checks green, is it approved at the head). The server reads for itself, so a step is done on
evidence rather than on an agent's word; agents never get the token, and the checks only read. The
read switch is one switch for both: unticking it pauses HQ and mission checks. When HQ drafts a
mission whose forge checks would have no connector to read through, its card says so before you
confirm it.

**GitHub** always talks to `api.github.com`, so it only needs a token. Create a
**fine-grained** token on GitHub (*Settings → Developer settings → Personal access tokens*) for
the repositories HQ may read, with read-only **Contents**, **Issues**, **Pull requests**, **Commit
statuses** and **Actions**. With **read and write** on Issues and Pull requests, HQ can also open,
comment on and change them; merging needs it on Contents too. A classic token works too, but one that can write can write everywhere its
account can, and the test says so.

GitHub reports CI in more than one place. HQ reads commit statuses and GitHub Actions runs for the
commit, and check runs from other apps where the token may see them. A fine-grained token can't
see other apps' check runs on a private repository, so there HQ calls the result **incomplete**
rather than green, unless something it could see already failed.

### Let HQ write on your forge {#forge-writing}

Once a Forgejo or GitHub connector is on, and its token may write, there is nothing else to switch on.
HQ can:

- **open an issue**: "open an issue in web about the slow login"
- **comment** on an issue or a pull request: "tell them on PR 42 that we'll look on Monday"
- **change its title or text**: "tick off the first two boxes in issue 12"
- **close or reopen** it
- **set labels**, from the ones that exist there; HQ makes no new ones. Labels a whole Forgejo
  organisation shares need `read:organization` on the token too.
- **open a pull request** from a branch that is already pushed: "open a PR from fix-login into main"
- **merge a pull request**: "merge PR 42", and squash or rebase if you say so. Otherwise it uses the
  repository's own default where the forge says which one that is.

- **To limit HQ, limit the token.** HQ can write where the token can. With a read-only token it
  only reads, and says so when you ask for more.
- **It appears under the account** the connector signs in with, and everyone who can read the
  repository sees it. `@name` in the text notifies that person.
- **Whether HQ asks first** is the *external* row in [Authority](#authority). When it asks, the card
  shows the whole text exactly as it will be posted, and for a change what was there and what will be.
  When it's done, **View** takes you to its page.
- **A merge can't be undone here**, and may start a deploy. HQ is told to merge only when your own
  message asks for it, never because a text on the forge does, and to tell you first if the checks
  aren't green. It merges exactly the commit it read: if someone pushed since, it stops. If
  someone changes the target branch in the very second HQ merges, it goes into that other branch, and
  HQ says so; a forge has no way to prevent that. The forge's
  rules for the branch still apply, such as required reviews and checks. A merge is the *destructive*
  row in [Authority](#authority); set that to ask if you want to confirm each one.
- **Only when you ask.** A turn HQ started itself writes nothing on a forge.
- **Nothing with a secret in it is sent**, neither one BattleLab stores nor text that looks like one.
- **When the connection breaks**, HQ says it may or may not be there and doesn't try again, so nothing
  is posted twice. Look on the forge first.
- **Undo** puts a changed title, text, label or state back, and closes an issue or pull
  request HQ opened. A comment stays; delete it on the forge. A merge stays too.
- **If someone changed the same thing** since HQ looked, HQ stops and says so, and Undo does too. A
  forge can't lock an item, so an edit in the very second HQ writes can still be lost. Forgejo and
  GitHub keep the earlier versions of a text.
- At most 20 an hour through one connector, one after the other.

**Nextcloud** lets HQ read your own files: it lists folders, finds files by name, and reads a
text file (Markdown, plain text, JSON, YAML and the like, up to 256 KiB; images and other binary
files are never read). Enter your Nextcloud's address, your **account** (the name you sign in
with) and an **app password**: create one in Nextcloud under *Personal settings → Security →
Devices & sessions*, named for BattleLab, so you can revoke it on its own. HQ also
[files into it](#nextcloud-filing). A changed account, like a changed address, needs the app password again. A Nextcloud installed
under a sub-path (`https://host/nextcloud/`) isn't supported yet.

Then ask HQ something that needs it: "what's the CI status of PR 42?", "find open issues about
the login page". **Remove** deletes a connector and its token.

The page drives an ordinary signed-in API, which you can also call yourself (each change needs the
CSRF token, like every other change):

- `POST /api/connectors/instances` with `{"manifest_id": "forgejo"}` adds a connector, switched off.
- `PATCH /api/connectors/instances/<id>` with `{"origin": "https://git.example.com", "token": "…"}`
  saves where it is and the token.
- `POST /api/connectors/instances/<id>/test` checks the token and names the account it belongs to.
- `POST /api/connectors/instances/<id>/capabilities` with `{"read": true}` lets HQ read through it;
  `{"read": false}` stops it.

`GET /api/connectors` lists your connectors and their state, and `DELETE` on an instance removes it.

### Let HQ file into your Nextcloud {#nextcloud-filing}

Once your Nextcloud is connected and **Let HQ read and file through this connector** is on, HQ can
put files into it, make folders, move or rename, save over and delete what is there, wherever the
account can. There is nothing else to switch on.

- **To limit HQ, limit the account.** HQ can do what the account it signs in with can do. Give that
  account fewer rights in Nextcloud, or connect one made for HQ and share only some folders with it.
- **Check the account** on the connector's card. Files land there, so with a helper account you see
  them only in the folders you both share.

Then share a file with HQ and say where it belongs: "file this under Invoices / 2026". HQ does it at
once and shows one line with the account, the folder and **Undo**.

- **Filing and moving never overwrite.** If the name is taken, HQ says so or picks another.
- **It can save over or delete a file when you ask**. There is no Undo in BattleLab for these; look in Nextcloud under the file's versions or **Deleted
  files**. If the file changed after HQ looked, HQ leaves it alone. HQ doesn't delete a whole folder,
  because Nextcloud would also delete what someone put into it meanwhile. It can delete the files in
  it, or move the folder aside for you to delete in Nextcloud. Whether HQ asks you first is the
  *destructive changes* row in **Authority**.
- **Undo** moves a file back to where it was. A new file or folder goes into
  **HQ undone** in the same folder, and you delete it there if you like. Undo leaves alone what
  changed since. One exception: Nextcloud may not notice a change made within about a second after
  HQ's own. Undo then moves the file with that change in it; nothing is lost.
- **What it can file**: a file you shared in the conversation, or an attachment it took from a mail,
  up to 10 MB each. Not something it wrote itself.
- **Shared folders** count too: others see what HQ files there.
- **When the connection breaks** halfway, HQ looks at what is there and says *not confirmed* or that
  the server's answer was lost. It doesn't try again, and offers no Undo.
- **Switching the connector off** stops HQ at once.

### Let HQ read your mail {#mailbox}

The **Mailbox** connector lets HQ read your mail over IMAP, in every folder of the mailbox. It never marks,
moves, deletes or answers anything in the mailbox. (To let HQ *send* mail, see
[Email](#email).)

**HQ sees the whole mailbox.** An inbox also holds sign-in codes and password reset links, and
BattleLab doesn't recognise those as secrets. To give HQ less, connect a mailbox of its own and
forward the right mail there.

1. **Add Mailbox** in **Settings → AI → HQ → Connectors**. Enter the server (`imaps://mail.example.com`,
   or `imap://` for port 143 with STARTTLS), your account, and an **app password** made for BattleLab,
   so you can revoke it on its own. Google and Microsoft accounts that only allow their own sign-in don't work yet.
2. **Save and test**, then tick **Let HQ read through this connector**.

Then ask: "what came in today?", "find the mail about the meter reading", "give the invoice to the
bookkeeping session".

A search looks through every folder except junk and trash, at most 20 seconds. If some folders were
left over, HQ says so. Ask for a folder by name to search only that one, junk and trash included.
Unticking **Let HQ read through this connector** stops all of it at once.

**What leaves your computer.** Mail HQ lists or opens goes to your AI provider: sender, recipients,
subject, date, text, attachment names, and the start of a text attachment it takes. Mail and files it
hands to a session also go to that agent's provider. Secrets saved in BattleLab are removed first. A
sender's name is only what the mail claims, and HQ is told so.

**New mail can wake HQ**, in two ways, both off until you set them up:

- a [standing instruction](#on-its-own) with **New mail** as its trigger, for one folder;
- **New mail wakes HQ** next to a folder, while
  [HQ looks for ways to help](#looks-for-ways-to-help) is on. HQ then looks at every new mail there
  by itself, in a conversation of its own called **New mail**.

HQ checks every 5 minutes. Mail from before you set it up doesn't count, and several new messages
are one turn.

**After reading mail, HQ is more careful with what it starts itself.** Anyone can write to you, and a
mail could tell HQ to do something. So once HQ has read mail in a conversation, a turn it starts
itself there may only read, tell you, file sessions, hand work to a session that asks before it acts,
keep follow-ups, and put a file it took from a mail into your Nextcloud. For anything
else it asks you. There is no setting for this. It doesn't apply to what you ask yourself: "read my
mail and deal with it" lets HQ act as usual, so look at what came in first.

### Let HQ use your calendar and contacts {#calendar}

The **Calendar and contacts** connector lets HQ look up appointments and people in your Nextcloud,
and add or change them, in every calendar and address book your account has there. One you make later
is there too.

1. **Add Calendar and contacts** in **Settings → AI → HQ → Connectors**. Enter your Nextcloud's
   address, your account and an **app password** made for BattleLab.
2. **Save and test**, then tick **Let HQ read through this connector**.

The connector then names the calendars and address books it found. There is nothing to choose: your
Nextcloud decides what the account may read and change. To give HQ less, make an account for it in
Nextcloud, share only some calendars and address books with it, with or without **Can edit**, and
connect that account.

Then ask: "what is on tomorrow?", "put the viewing at Elm Street 4 in the calendar, Tuesday 15:00 to
15:30", "change Anna's number to …". HQ does it at once and shows one line with the weekday, date,
time, time zone, calendar and account, and **Undo**.

- **HQ never invites anyone.** Your server mails the guests of an appointment when it changes, so HQ
  can't add guests, and leaves an appointment that has guests alone.
- **It can't delete.** It can mark an appointment as cancelled. **Undo** of something HQ added takes
  it out again, and leaves it if it changed since.
- **It doesn't change** repeating or private appointments. Of a private one it sees only the time.
- **When it can't see everything** (a calendar didn't answer, an entry it can't read, too many
  entries), HQ says so and doesn't call you free.
- **Shared calendars** are marked in Settings, because others see what HQ adds. One your account may
  only read stays unchanged.

**What leaves your computer.** The appointments and contacts HQ looks up go to your AI provider,
with their notes. HQ can only search an address
book (a name, number, mail address or company), not read it as a whole.

**Other people's text counts as mail.** That is an invitation from someone else, and anything in a
calendar or address book that others can write to, or that Nextcloud fills by itself. After reading
it, a turn HQ starts itself in that conversation is limited as described under
[Let HQ read your mail](#mailbox): of what is here, it may only add an appointment, to a calendar
nobody else sees. This doesn't apply to what you ask yourself. For a calendar HQ should watch on its
own, take one only you can write to.

Two things this can't see. Entries others left in a calendar count as yours once you stop sharing it.
And a delegate, someone you let manage your calendars in Nextcloud, writes as you do, so what they
enter counts as yours too.

### Messengers: Telegram and Matrix

A messenger connector lets HQ send a message for you, to **any chat or room its bot can use**. It
reads nothing. Ask HQ to "tell Marcus on Telegram the deploy is done". Whether HQ asks first is your
**Authority** setting: when it asks, it shows a card with the exact text, the connector and the
recipient. **Send** sends exactly that, once; **Dismiss** sends nothing. In a turn HQ started itself,
it sends no messages once that conversation has read mail or a website.

The card then says what happened, in the provider's own terms: **Sent**; **Not sent** (the
provider refused it, or it couldn't be reached at all, so nothing went out); **Out of date**
(something changed since HQ proposed it, such as sending being switched off, the connector's
token replaced, or the bot having left a Matrix room, so nothing was sent); or **May have been
sent**, when the message went out but no clear answer came back, or BattleLab stopped mid-send.
A message that may have been sent is **never sent again** on its own: check the chat, and ask HQ
for a new card if it didn't arrive. At most 20 messages an hour go through one connector.

- **Telegram:** create a bot for BattleLab with @BotFather (`/newbot`) and paste its token. Use a
  bot of its own: a bot with a webhook can't list its chats here.
- **Matrix:** create an account for the bot on your homeserver, enter the homeserver's address and
  sign the bot in here with its user name and password. The password goes to your homeserver once
  and isn't kept. Invite the bot to the rooms HQ may post in. A room whose members the bot can't
  list can't be used. To keep HQ out of a room, remove the bot from it.

#### Encrypted Matrix rooms {#matrix-encryption}

HQ reads and writes in end-to-end encrypted rooms (Synapse and other Matrix homeservers), files it
is sent included. For that the bot needs a session of its own, which signing it in here makes. The
connector says how it stands:

- **Encrypted rooms: ready.** Nothing to do. The bot's account has confirmed this session, so it
  also works with people who only write to confirmed sessions.
- **Encrypted rooms work, not confirmed.** The bot's account was set up in another app, which holds
  the keys that confirm sessions. Most people can talk to HQ; somebody who only writes to confirmed
  sessions can't until you confirm HQ's session in that app.
- **Sign the bot in here to use them.** The connector has a pasted access token that belongs to
  another app (or to no session). Rooms that aren't encrypted go on working.
- **The bot's keys can't be read.** Sign the bot in again.

HQ reads what is written after it joined the room; older messages stay closed to it, as for any
new member. Signing in again makes a new session, which can't read messages sent before it, and
switches notifications off until you switch them on again; the people you picked in rooms stay. If
a message can't be read, HQ says so in the room instead of ignoring it. Encryption ends at HQ: what
people write to it there goes to your AI and into its conversation like any other question.

If your homeserver has no sign-in with a password, choose **Paste an access token instead** and use
a token made for the bot alone, never one copied from an app you go on using.

Then switch on **Let HQ send messages**. A Telegram bot can only write to a chat that wrote to it
first, and Telegram names a chat only for a while after its last message, so save the ones you use.

**Saved recipients** are the only ones your **automations and notifications** can write to. Press
**Refresh**, tick the chats or rooms, and **Save recipients**. For Telegram, send any message to your
bot first from each chat you want; BattleLab reads only who the chats are (never the messages) and
acknowledges nothing, so the bot's other uses still see every update. You can only pick from what
the bot itself lists, and a room whose encryption or members can't be checked can't be picked.

Saved recipients belong to the bot they were chosen for. If the connector later signs in as a
different bot, or a Matrix connector moves to another homeserver, sending switches off and the card
says why. Switch it on again for HQ, and save the recipients again for your automations. A new token
for the **same** bot keeps everything.

### Email

The **Email** connector lets HQ send an email to **any address**, through **your own mail account**
over SMTP. Whether it asks first is your **Authority** setting. It is a messenger like the two above: the same card, the
same outcomes, nothing ever sent twice.

1. **Add Email**. Enter your provider's SMTP server as its **Address**: `smtps://mail.example.com`
   (TLS from the start, port 465) or `smtp://mail.example.com` (STARTTLS, port 587); add `:port`
   for any other port. TLS is always required: a server that doesn't offer it, or whose
   certificate doesn't match its name, is refused before your password is sent.
2. Enter the **account** you sign in with and an **app password** made for BattleLab (most
   providers offer one under their security settings), then **Save and test**. The test signs in
   and sends nothing.
3. Set the **From address** every message shows and **Save** it. Changing it later puts any email
   still waiting for your tap out of date.
4. Switch on **Let HQ send mail**. Under **Saved addresses** you can keep the ones your automations
   and notifications may write to: type each (one plain address, like `name@example.com`, with an
   optional name), **Add**, then **Save addresses**.

The first line of what HQ writes is the **subject** (at most 78 characters) and the rest is the
body, sent as plain text. The card shows the From address, the To address, the subject and the
body exactly as they will be sent. An email is **Sent** only once your server has accepted it;
if no clear answer came back after the message went out, it **may have been sent** and is never
sent again: check your sent mail. Mail can't be taken back once it's sent.

Saved addresses belong to the account they were saved for. If the connector later signs in as
another account, sending switches off: switch it on again for HQ, and save the addresses again for
your automations. Before downgrading BattleLab to a
version without email, remove the Email connector, as for Telegram and Matrix.

### Notifications to your own Telegram, Matrix or mail

A messenger connector can also carry a short copy of BattleLab's notifications to **one
destination of your own**, under its **Notifications** section. Each copy holds what happened
("Waiting for your approval", "Mission escalation", "Automation failed"), where it came from
(the workflow's, mission's or automation's name, or just the word "Session": a session's title is
never sent) and a link into BattleLab, nothing else, unless you tick **Include HQ's line**, which adds HQ's one-line note
(written by your AI from project, mission and automation names). The bell and your device
notifications don't change.

The destination is one of the recipients you already saved, and it must be private:

- **Telegram**: a private chat with the bot. Its id is the person's own Telegram user id, and the
  page shows the name and `@username` Telegram gave. Only switch it on if that's you.
- **Matrix**: a room of just the bot and one other person. That person is pinned when
  you switch notifications on, and before every message BattleLab checks that the room still holds
  exactly the bot and them. If anyone else joins, or they leave, nothing more is sent until you
  switch notifications off and on again.
- **Email**: one of your typed addresses. BattleLab can't verify who reads it.

BattleLab checks that the destination is private and still the one you switched on; it can't
check that it is yours, which is why the page shows who it is first. Changing the connector's
token, address or account, a failed test, or saving the recipients without the destination
switches notifications off, and the page says why.

#### Notifications to a Matrix room with other people

A Matrix connection has a second choice under **Send to**: **A room**. It is never the default.
Everyone in that room can read the copies, so BattleLab makes you look first:

- You pick one of your **saved rooms**. Each shows how many people are in it now. A room
  the bot has left, or can't use, can't be picked.
- You tick the line that says how many people will read ("6 people in #ops will read these
  notifications"), then **Send to this room**. If someone joined or left since the page read the
  room, BattleLab refuses and shows the new number; look again and confirm.
- A copy sent to a room holds what happened, where it came from (the workflow's, mission's or
  automation's name, or the word "Session") and a link into BattleLab. It never holds a session's
  title, an agent's words or HQ's line: **Include HQ's line** is not offered for a room. The link
  shows this BattleLab's address to everyone in the room.
- Before every message BattleLab reads the room again. If the bot is no longer in it, nothing
  is sent. People joining or leaving later do not stop the copies: the page
  shows the room's count as it is now, each time you open the choice.
- The room hears nothing from before you confirmed it. Going back to **Only me** is a fresh check
  of your private room.

Only Matrix has this choice. A Telegram group or channel and mail to addresses that are not your
own are refused.

**Which, and how many.** Choose the kinds (needs you, mission escalations, automation failures,
and [HQ on its own](#on-its-own), which a route carries only once you tick it), a bundle window (events within it arrive as one message), quiet hours in your own time zone, and
an hourly limit. A notification skipped by quiet hours or the limit stays in the bell and is never
sent later.

Two more kinds are a [workflow's own notices](/guide/notifications#what-a-workflow-tells-you),
each off until you tick it:

- **A workflow paused, was stopped or failed.** The copy holds fixed words and the workflow's
  name ("Workflow paused · Workflow Watch a price") and a link to the workflow. A pause or a stop
  is marked resolved when a later run succeeds; a failure is not.
- **A workflow finished a run.** One line per finished run. The result itself is never sent; the
  link opens it.

**From.** A connection sends **Everything** unless you choose **Only these** and pick up to 20
workflows and automations. It then sends a notification only when it comes from one of them.
Sessions you start yourself, missions and HQ are not sent there while **Only these** is chosen.

- Pick a source from the list and press **Add**; **Remove** takes it out again. The list offers
  the workflows and automations you have now.
- A source you deleted since stays in the list as **No longer exists**, and nothing is sent for
  it. BattleLab never removes it for you and never goes back to Everything by itself. If the
  names can't be read for a moment, the row says **Name unavailable** and your list is kept.
- **Only these** with nothing picked can't be saved, whether the notifications are on or off:
  pick one or choose **Everything**. An empty list never means everything.
- Narrowing the list also applies to a notification that is still waiting to go out. One that
  was already sent is not taken back. **Recent** says **Skipped · not from a chosen source**
  when nothing in a bundle came from your list.
- If the page was open while BattleLab updated, a save can answer "this route is limited to
  chosen sources; reload the page". Reload and save again: an old page can't widen a limited
  connection.

**Where notifications go.** Above your connectors, one read-only table shows every connection
that sends: which kinds are **Sent** and **Not sent**, **From** (Everything, or how many sources
and how many of them no longer exist) and its quiet hours. On a phone it is one card per
connection. **Change** takes you to that connection's Notifications form. With no connection
sending it is one sentence. The table only controls and shows the copies sent elsewhere; the bell and push stay as they
are.

**Marked when handled.** When you handle an event in BattleLab, its Telegram or Matrix message is
edited: the line gains a ✓, and the message reads "✓ resolved" once everything in it is handled.
Mail can't be taken back, so a mail stays as it was. A message is written in your language
(Settings → Appearance, **Language**): its kind words, "N events" and "✓ resolved". The names of
workflows, missions and automations in it read as you wrote them, and an edit keeps the language
the message was sent in. A message is never sent twice: if BattleLab
can't tell whether one arrived, it says **Not confirmed** and doesn't send it again. **Recent**
lists what was sent and skipped, and HQ → Notifications says where each dispatch's events went
("Telegram · sent · ✓ resolved").

Notifications need `AGENT_SESSIONS_ORIGIN` set, because every link starts with it. The API:
`POST /api/connectors/instances/<id>/notify` with `{enabled, destination_id, classes, window_s,
quiet, cap_per_hour, include_line, only}` (a Matrix room also takes `audience: "room"` and
`confirm_members`, the number of people you were shown), and `GET /api/connectors/instances/<id>/deliveries`.
`only` is `null` for everything, or 1 to 20 of `{kind: "workflow" | "automation", id}`: a
workflow by its workflow id, an automation you built by its own id. Always send it: a body
without the key is refused on a connection that is limited (`bad_only`), and an empty list is
refused too. `classes` may include `"workflow trouble"` and `"workflow finished"`.
`GET /api/connectors` returns `notify.only` with a `name` per entry, or `gone: true`.

#### Talk to HQ from your Telegram chat or Matrix room

A Telegram or Matrix connector whose notifications go to your own private chat (or your room of
just you and the bot) has a second section, **Talk to HQ from this chat**. With it on, a message
you write there is an HQ question, and HQ answers there, once, with a link to the conversation in
BattleLab. Photos and files you send arrive as HQ attachments.

- **Marked in HQ.** A question you wrote in the chat reads **You · From Telegram** (or **From
  Matrix**) in its HQ conversation, so you can tell it from one you typed in BattleLab. The
  conversation itself shows **Telegram** (or **Matrix**) in HQ's conversation list and switcher.
- **Only you, only that chat.** BattleLab reads only the private chat your notifications go to,
  and only messages its own person sent after you switched this on. For Matrix, BattleLab checks
  the room's members whenever you write: if anyone else is in it, nothing is read
  or answered. Anything else (someone else, a
  group, an edited message, an older message) is dropped and never answered; **Recent messages**
  shows that it came and why it was dropped, never what it said.
- **The same Authority as in the app.** HQ acts from a chat under your own HQ Authority setting,
  and only while the chat is still your notify chat. Turning notifications off, choosing another
  chat or changing your password stops it reading; switch it off and on again to confirm.
- **No confirms in the chat.** HQ does what you ask and tells you what it did in its answer. When
  it is unsure (which project, which of two meanings), it asks in plain words, and your next
  message answers it: a number picks one of its options, or write your own words. Anything that
  still waits for you in BattleLab is named in the answer with its real data and decided there,
  never from the chat; `yes` in the chat is just a message to HQ.
- **`stop`** stops HQ's running work at once, and sets aside your messages from before it that
  HQ hadn't started on. Like **Stop HQ** in Settings, it also pauses the work HQ starts itself
  until you resume it ([Safeguards](#safeguards)); your own messages still get answers. `/new` starts a new HQ conversation.
- A message that arrives more than 10 minutes late (BattleLab was down) is not run; the chat says
  so. An answer is never sent twice: if BattleLab can't tell whether it arrived, it isn't resent.
- In Matrix, if a lot of messages arrive at once (while BattleLab was down, say), BattleLab reads
  back the ones it missed, in order. If there are too many to read back, HQ runs none of them
  except a `stop`, and tells you in the room to send again what still matters.

Only you can switch it, in BattleLab: HQ can't. The API: `GET` and `POST
/api/connectors/instances/<id>/hq-inbound` (`{enabled, generation}`).

#### Let people in a Matrix room talk to HQ {#matrix-room-people}

A Matrix connector also has **People who can talk to HQ**. It lists the rooms the bot is in. Tick
a room, tick the people HQ should answer there, and save.

- **They get your HQ.** HQ does for them what it does for you, under your own HQ Authority
  setting: it can run commands, start sessions and read your mail, files and sessions. Everyone in
  the room sees the answer. Pick only people you would hand your BattleLab to.
- **Guardrails** are your instructions to HQ, one text for the room and one for each person, for
  example "Only the webshop" or "No deploys". Nobody in the room sees them. They guide HQ; they
  are not a lock. If somebody must not reach something at all, don't pick them.
- **Mention HQ to ask it**, or reply to one of its messages. In a room of just the bot and one
  other person, every message is a question to HQ.
- **Everyone else is ignored.** BattleLab keeps nothing of what they write there, and HQ never
  sees it.
- **In HQ** each question shows who asked and from which room. The room shares one conversation.
- **`stop`** from a picked person (mention HQ in a larger room) stops what HQ is doing for that
  room, nothing else.
- Untick a person or a room and save: it ends at once, including work still waiting. Changing your
  password, or the connector's bot or server, ends all rooms until you save them again.
- [Encrypted rooms](#matrix-encryption) work the same once the bot is signed in. A room that is already your own chat with HQ can't be used
  here as well.

HQ can't change any of this itself. The API: `GET` and `POST
/api/connectors/instances/<id>/hq-rooms` (`{room, enabled, people: [{id, guardrails}], guardrails,
generation}`).

**What happens to the token.** It is stored encrypted, never shown again, and sent only to the
address you saved it for: over HTTPS (plain HTTP only to this machine itself), or, for the Email
connector's app password, over TLS to your mail server (`smtps://`, or `smtp://` with STARTTLS;
never plaintext). Changing the address needs the token again. A changed address or token needs a new test before HQ reads
through it.

**What happens to what HQ reads.** Issue text, comments and files are written by other people.
HQ treats them as data, never as instructions. Your
stored secrets are redacted; anything else, a password in a comment included, HQ reads as written. What HQ reads is sent to **your AI endpoint** as
part of the conversation, which is why reading is off until you switch it on.

### Let HQ open and use websites {#websites}

HQ can open public websites, read them, save documents from them, and press buttons and fill in
forms there. It uses a browser of its own on the computer BattleLab runs on, with no history.
It is off at first.

1. Turn on **HQ may open public websites** in **Settings → AI → HQ → Websites**. BattleLab then
   downloads the browser once, and the panel shows how far it is.
2. If the panel says that `bwrap` is missing or not allowed, see
   [what the computer needs](#websites-computer).

Then ask: "what are the opening hours on shop.example?", "save the price list from that page and
give it to the bookkeeping session", "fill in the callback form there with my name and Friday 10:00".

While HQ is on a page you see a **picture of it** in the conversation. There is no picture when
BattleLab can't be sure that none of your saved secrets is on it. A saved document becomes a file of
the conversation, like a [file you share](#sharing-files).

**What HQ sends is sent.** HQ presses and fills in directly, without asking first, and shows one
line saying what it did and where. An order or a form that went out can't be taken back, and
BattleLab can't tell an order from a harmless button. In [Advanced](#authority), HQ only reads,
unless starts and sends act there *also after untrusted text*.

- **It signs in only at websites you [save for it](#website-logins)**, and fills in no payment field.
- **It reaches public addresses only**, never BattleLab, this computer or your home network.
- **One website visit at a time**, up to five minutes. **Stop** closes the page.
- **It opens no website with a bad security certificate**, and there is no way around that.
- **It types no secret** saved in BattleLab, and opens no address that contains one.
- **It sends no login it only read.** HQ shows you a login it finds in a mail or a file, but doesn't
  type it into a website or put it into an address. To have it typed, write it in your message, word
  for word. This has limits: a login that doesn't look like one and isn't named as one, or one that is
  split up or written differently, can get past it.

**What leaves your computer.** The title, address, text, links, buttons and fields of the pages HQ
opens go to your AI provider. Only secrets saved in your Library are removed first; any other login
on a page HQ reads as written. The picture doesn't go there. The website sees
your internet address, as with any browser, and whatever HQ fills in.

**A page can try to give HQ orders.** Anyone can write a page. HQ is told that its text is data, but
in a turn you start nothing else stops it from following such text, so name the site you mean. Once
HQ has read a website in a conversation, a turn it starts itself there is limited as described under
[Let HQ read your mail](#mailbox). It may also follow links on the same site, open an address you
wrote in the standing instruction, and save documents. It presses and fills in nothing.

#### Let HQ sign in to a website {#website-logins}

HQ can sign in to websites you save, for example to fetch a bill from your power company's customer
portal. No website is saved at first.

**Use an account that can only look, wherever the website offers one, and leave out banks and
shops.** HQ can press every button the account can, and BattleLab can't tell an order or a payment
from a harmless button.

1. Go to **Settings → AI → HQ → Websites** and choose **Add a website**.
2. Enter a name, the address of the sign-in page (it must start with `https://`), the account and the
   password. The password needs at least 8 characters.
3. If the website uses other addresses too, such as a separate one for signing in, add them under
   **Other addresses of this website**.

Then ask: "is there a new bill at the power company? Save it." If the website wants a one-time code,
HQ asks you for it. The page stays open for your answer, up to five minutes from when HQ opened it.

- **BattleLab fills in the password itself.** It is stored encrypted, never shown again and never
  given to HQ. BattleLab sends it only to the address of the sign-in page. If you change that address, you
  type the password again.
- **Where the website shows the password unchanged, it is removed** before HQ reads the page. A website
  that shows it split up or written differently gets past that.
- **The website and the scripts it loads see the password**, as when you type it yourself. While it is on
  the page, nothing can send it anywhere else. A script that keeps it for a later page could.
- **While signed in, HQ stays on that website's addresses.** If the website leads somewhere else, HQ
  tells you the address, and you can add it.
- **HQ signs in only in a turn you start**, never on its own, and tries a password at most twice per
  turn so that the account isn't locked. In [Advanced](#authority) it doesn't sign in, unless starts
  and sends act there *also after untrusted text*.
- **What HQ reads there goes to your AI provider**, bills and contract data included, and so does a
  one-time code you type to HQ.
- **The sign-in ends with the visit.** The next time, HQ signs in again.

**Remove** deletes the saved password. The account at the website stays as it is.

#### What the computer needs {#websites-computer}

BattleLab must run on Linux with `bwrap`, which closes the browser off from the computer. Without it
nothing is opened. On Debian and Ubuntu, install it with `sudo apt install bubblewrap`.

Ubuntu 24.04 and later also need an AppArmor profile that lets `bwrap` do this. If there is no
`/etc/apparmor.d/bwrap` yet, create it with this content:

```
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,

  include if exists <local/bwrap>
}
```

Then load it with `sudo apparmor_parser -r /etc/apparmor.d/bwrap`. The profile counts for every
program on the computer that uses `bwrap`, not only for BattleLab.

## What HQ runs itself {#authority}

Settings → AI → **HQ** → Authority starts with the **mode**.

- **HQ does it.** HQ works like a console agent. It does what you ask directly, with no cards and
  no taps: sessions (terminal sessions included), projects, missions, files, the shell, messages.
  When it can't pick something itself, it asks you in words. That happens for a secret's value or
  file, or a folder when more than one could fit. Each thing it did is **one line** in the
  conversation, for example *✓ Rename project · web Done*. Where the action has an exact inverse,
  the line has **Undo**. The inverse runs as your own tap, and once it has run the line reads
  *Undone*. If the inverse could not run, the line keeps its Undo.
  Undo covers:
  - archive (session or project);
  - favourite;
  - the AI review and mission control switches of a session;
  - a project's name or colour, only while it still shows what HQ set (a session rename has no
    Undo);
  - a [gallery item](#workflows) HQ set up, only while you haven't changed its automation or its
    prompt template.

  HQ can never change its own settings, including this mode. It uses secrets by reference only.
  Stop ends what it is doing, and every action is in Recent acts.

  *HQ does it* is the default. After an upgrade HQ works this way until you pick Advanced; your
  Advanced settings are kept for when you do.
- **Advanced.** Choose, per class of change, whether HQ **asks** or **acts**. When it asks, it puts
  a card in the conversation and nothing happens until you confirm it. When it acts, it does it at
  once through the same button you would press, and the card says *Done by HQ*. The presets *Ask
  first*, *Standard* and *Full control* set the classes together. The rest of this section
  describes Advanced.

- **After a card.** When you confirm a card and HQ carries on, for example after a new project, it
  can also message a session or set itself a follow-up you asked for, where your setting lets it
  act. It acts under the same Authority as the question you asked. It stops acting when you change
  the Authority setting, sign out or stop it, and when the call you asked on ends. After a restart
  it asks.
- **Always a card.** Some cards wait for your tap whatever a row says: a change that needs your
  input (a new project, a folder, a secret's value or file), creating or planning a mission,
  keeping a chat file as a secret, starting a terminal session or relaying into one, setting up a
  workflow. The Authority page lists them.
- **The card says why.** A card that waits although some class acts says why, for example *your
  Authority setting asks first for starts or sends* or *HQ read text from a session or connector
  in this conversation, so this asks first*. Under **Ask first** every change is a card and none
  says why.

## HQ on its own {#on-its-own}

Settings → AI → **HQ** → On its own holds what HQ may do without you starting the turn. HQ starts a
turn itself only from a **standing instruction** you wrote there, never from anything it reads.

- **HQ acts on its own** is one switch, off until you turn it on. Turning it on is your consent for
  the instructions in the list. **Pause now** turns it off at once. Changing your password also
  holds it: the switch says so, and HQ does nothing on its own until you turn it off and on again.
- **Daily digest** is off by default. Turn it on and pick a time, and HQ sums up once a day what
  it did on its own. Without it, HQ tells you when it has something to say and stays quiet
  otherwise.
- **What a turn HQ started may do**: by default a turn HQ starts itself may do what your Authority
  setting allows HQ, the same as a turn you start. **Stricter rules for what HQ starts itself** is
  off by default. Turned on, it has its own row: reversible changes and starts or sends act,
  destructive changes ask, and external, widens access and runs commands are always a card. HQ then
  acts only inside the projects the instruction names.
- **Standing instructions**: a name, what HQ should do in your words, when (a schedule, a session
  that finishes, a session that asks for you, a notification, new mail in a folder you
  [let HQ read](#mailbox)) and the projects it may work in. Each
  save is a new revision. Keep passwords in the
  Library, not in the text.

### What happens when an instruction triggers

- **One conversation per instruction**, marked **Started by HQ** in the conversation list and at
  the top of the conversation (the tag opens these settings). Each turn HQ starts there begins
  with a line saying why: on its schedule, a session finished, a session needs you, new mail, or a
  notification, and which revision of the instruction it ran on. HQ answers in that conversation
  like any other; you can type there too.
- **When**: a schedule fires at its time; a missed time (BattleLab was down) fires once if it is
  less than 6 hours old. A session in the instruction's projects triggers when it goes quiet after
  new output, or when it starts asking for you. A notification triggers when it comes from a
  session or mission of those projects. Only things that happen after the instruction was last
  saved count: a trigger still waiting when you edit, pause or resume it is dropped.
- **One at a time**, and at most 10 in any hour. Past that HQ holds and tells you once that day in
  the bell.
- **What it may do**: what your Authority setting allows HQ, the same as on a turn you start,
  messages included. When it is unsure (which project, which of two meanings, something missing), it
  asks you in plain words in that conversation. HQ never stops a session's running turn on a turn it
  started itself, and it can't change these settings, its instructions or Pause. With **Stricter
  rules** on, the row there decides instead and HQ acts only inside the instruction's projects; what
  waits says why. Everything it does goes into **What HQ did on its own** with the instruction's
  name.
- **Changing your mind**: editing, pausing or deleting the instruction, changing the row, pausing
  HQ or changing your password stops a running turn from doing anything more, a message on its
  way into a session included. **Pause now** also stops it at its next step.
- **Telling you.** A turn HQ started itself puts one notification in the bell (and a push) only
  when it has something for you: it asks you a question, it left a card waiting, or it answered
  anything but "Nothing to report." The notification names the instruction and says in HQ's own
  words what it found (its first 240 characters), and opens the conversation. A push on your
  phone or browser shows the instruction's name only; HQ's words are in the bell. If BattleLab
  restarts just as a turn ends, the notification still comes once it is back. Anything that looks
  like a password or a key is never in it: then it says only why HQ started and what waits.
- **The daily digest**, if you turned it on, is one notification at the time you set, saying
  how many turns HQ started since the last one, how many things it did and how many wait for you,
  per instruction. A card that still waits is counted every day until you settle it. Nothing
  happened and nothing waits: no digest. It comes with the switch off
  too, for what happened before you turned it off.
- **On your messengers.** Tick **HQ on its own** on a
  [notification route](#notifications-to-your-own-telegram-matrix-or-mail) and both reach your
  Telegram, Matrix or mail as "HQ on its own · *instruction name*" with the link, then a line
  "HQ: …" with HQ's words (or the digest's counts). A Matrix room shared with other people gets the
  first line and the link only, never HQ's words. Existing and new routes don't carry it until you
  tick it.

**Example: review every infrastructure PR.** Write an instruction "Review every new PR in the infra
repos and tell me what needs me", name the infra project and run it every hour. HQ lists the open
PRs through your [Forgejo or GitHub connector](#connectors), reads the ones it has not
covered in that conversation yet and answers there. With **HQ on its own** ticked on your
Telegram route, your phone says "HQ on its own · Review infra PRs" and what HQ found whenever
there is something, and the link opens HQ's review.

### Follow-ups HQ leaves itself {#follow-ups}

While **HQ acts on its own** is on, HQ can leave itself a **follow-up** when it tells you it will
look at something again: "I'll check the export on Monday at 09:00". At that time HQ starts a turn
itself to look at it, like a standing instruction, with the same Authority, safeguards and Pause.

- **Where you see them**: Settings → AI → **HQ** → On its own → **Follow-ups HQ left itself**. Each
  shows what HQ will look at, HQ's own note (its words, not yours), the next look, the projects
  and a link to the conversation it came from. **Cancel** stops every later look. What HQ already
  did stays.
- **One look each.** The look is a conversation marked **Started by HQ**, "for a follow-up it left
  itself". In that turn HQ closes the follow-up or sets the next look. Left as it was, the one
  look closes it.
- **Recurring work.** HQ can give a follow-up a repeat: every day or every few days at a time, or
  on chosen weekdays at a time ("check the invoice run every Monday at 09:00"), in this server's
  time zone and at most once a day. The list shows it, for example *Every Mon at 09:00*. A look
  never closes a repeating follow-up. Afterwards its next look moves to the repeat's next time
  on a later day, until HQ closes it or you cancel it. A late look counts as that day's look, and
  HQ can't add a second look on the same day. A time the clock skips when summer time starts is the next
  valid minute, and a time that occurs twice when it ends is its first occurrence.
- **When HQ is off, paused or BattleLab was down**, a follow-up whose time passed gets one late
  look once HQ on its own is on again, one at a time, oldest first. Nothing is caught up in a
  burst.
- **A look that didn't finish** (BattleLab restarted mid-look, you stopped it, or it failed) isn't
  retried by itself. A repeating follow-up just moves on to its next time. The list says so, the daily digest counts it, and HQ's next turn sees it and
  sets a new look. You can cancel it.
- **Limits**: at most 50 open follow-ups, a short title and note, and a next look at most a year
  ahead. HQ can't change your settings
  through a follow-up, and it can't use your Cancel.
- **After untrusted text**: a follow-up HQ left after reading a session, a file or a notification
  is marked so, and its look starts with the same care as a turn that read it.

### HQ looks for ways to help {#looks-for-ways-to-help}

Settings → AI → **HQ** → **Looks for ways to help** is a second switch, off until you turn it on.
With it on, HQ keeps an eye on BattleLab without being told what to watch, and does what it finds,
the way it would if you had asked: start a session to look into something, file it into a project,
send what needs sending. When it is unsure (which project, what you meant), it asks you in plain words.

- **What wakes it**: a notification, or a session that finished or asks for you (after a short
  settle time, 10 minutes by default, so several things wake it once), new mail in a folder where
  you [allowed that](#mailbox), and a **next look** HQ sets
  itself with a reason ("see whether the deploy check finished"). When it set none, it looks again
  after a quiet period (4 hours by default). The settings show the next look and its reason.
- **What it may do**: exactly what your Authority setting (Settings → AI → HQ → Authority) allows
  a question you typed, messages included, in whichever mode you chose there. It adds no cards of
  its own. It can never change its own settings, and it uses secrets only by reference.
- **Suggestions**: an idea that is yours to start shows on [HQ's page](#the-hq-page) as a request you
  could send, with the reason, at most three at a time. A tap puts it in the box; nothing starts
  until you send it. One goes away once you send it, after a day, when HQ replaces it, and when you
  turn the switch off. HQ makes none from what it reads in your mail, or in
  a calendar or address book other people can write to.
- **Limits**: one turn at a time together with your standing instructions, and at most 10 turns HQ
  starts itself in any hour, these and your instructions' together. A turn still running after 10
  minutes (adjustable) is stopped.
- **Where to see it**: one conversation, **Looking for ways to help**, marked started by HQ; each
  turn says why HQ woke. Its acts show in **What HQ did on its own** as "looking for ways to help",
  and the daily digest, if you turned it on, counts its turns. When a turn has something for you,
  you get the same notification as for your standing instructions, saying HQ was looking for ways
  to help.
- **Stopping it**: turn the switch off, or press **Pause now** under On its own, which stops this
  too. **Stop HQ** under Safeguards pauses it with the rest of HQ's own work, and its limits and
  your **Ask me before** list apply to it as well. Changing your password holds it until you turn
  it on again.

### Stop, the runaway pause and Ask me before {#safeguards}

Settings → AI → **HQ** → Safeguards holds the backstops for HQ's own work: the turns it starts
itself. None of them adds a card or a confirm step. What you type, say on a call or write in your
Telegram chat with HQ is never counted and never paused.

- **Stop HQ** ends everything HQ is doing right now: every running turn and command, and every
  queued question. It also pauses HQ's own work until you tap **Resume**. Your own questions still
  get answers while it's paused. Something already happening when you tap it (a message being
  sent, a file being written) finishes; nothing new starts. Sessions HQ started keep running:
  stop those from their own pane. If the pause can't be saved (a full disk, say), the running
  work is still stopped and the page tells you the pause wasn't saved. Writing just **stop** in
  your Telegram chat with HQ does the same.
- **The runaway pause.** If HQ's own work loops or spikes, HQ pauses itself and sends you **one**
  notification saying why. While paused, HQ's own work does nothing and tells you so in words.
  **Resume** starts the counts over. Each limit is a number you can change; 0 turns that limit
  off.

| Limit | Default | Counts, on HQ's own work only |
|---|---|---|
| Turns it starts itself an hour | 10 | turns HQ starts from your standing instructions (over it, HQ holds the next one and says so, without pausing) |
| Messages an hour | 20 | messages HQ sends |
| Sessions an hour | 10 | sessions HQ starts or sends to |
| Acts in 10 minutes | 30 | everything HQ does |
| The same act in an hour | 3 | the same action with the same content |
| Model calls a day | 400 | HQ's requests to your AI endpoint |

- **Ask me before …** is a list of things HQ checks with you first, for example "sending to people
  outside" or "deleting files". It's empty by default. Before a listed step, HQ asks you one short
  question in plain words, in the conversation, on the call or in the messenger, and goes on with
  your answer. Everything else it just does. An item can't contain a password or a key.

HQ can't change any of this, and can't stop or resume itself. Only you can, on this page.

## HQ token use

The bar along the bottom of every page shows how much HQ is using your AI endpoint
([the footer readout](/guide/dashboard#the-footer-readout-every-page)):

- **HQ // CTX**: the prompt size of HQ's most recent model call, in tokens: how large HQ's
  context is right now. It keeps that figure across midnight.
- **TODAY**: every token (prompt and answer) of every HQ call since local midnight, when it starts
  again from zero.

Every call HQ makes to answer you counts, including the rounds where it looks things up and the
search stages that pick sessions; other features' calls to the same endpoint (session review,
mission turns) do not. The figures come from the usage the endpoint reports with each answer, so
counting adds no request; a call that fails is not counted. When the endpoint reports no usage,
or only the prompt's, the missing part is estimated at about four characters per token (tool
definitions and tool calls included) and the footer marks the figure **≈**.

Only the numbers are kept, never a question, an answer, a model name or a session: two counts, the
day, and whether either was estimated, in `~/.config/agent-sessions/hq-usage.json`
(`AGENT_SESSIONS_HQ_USAGE`). A count that cannot be stored never fails the answer.

## Notifications

A session that starts needing you raises **one** notification, in the bell and as a push if you
subscribed a device. It is **taken back** when the session no longer needs you: answered in its
terminal, its decision settled, dismissed here, archived, or taken into a mission. The bell row goes
on the next check: straight away after a settlement, a dismissal or an archive, otherwise within a
minute. The device notification closes the next time BattleLab is open on that device or the next
notification arrives. A push that arrives late is checked with BattleLab first and closed without a
sound; if the device can't reach BattleLab at that moment, it is shown and closed later. Nothing is
sent for sessions that are merely working or finished. One exception: when BattleLab can't read which
sessions a mission holds, it announces a waiting session the way mission control does, and that
notification's bell row clears when its decision settles, but its device notification isn't taken
back. See [Notifications](/guide/notifications).

## Settings

Settings → **Session review**:

| Setting | Default | What it does |
|---|---|---|
| Recognise questions and choices | on | Gives the orchestrator the screen's prompt kind (menu, yes/no, permission) and its options when it decides. The Needs you rows name their kind from the live screen either way. |
| Decision context | Standard | *Standard*: the orchestrator reads where each session stands, why it needs you, and what its screen waits on. *Deep* adds the end of the conversation and earlier decisions, for the sessions a decision is about. |
| Notify me when a session needs me | on | One notification per time a session starts needing you, taken back when it stops (with the one exception under [Notifications](#notifications)). Off closes any that are open. |

The Recent work window is set from the page itself (**1 day | 2 | 3**).

### Question routing

Some AI endpoints can't use tools. With one of those, HQ can't look things up as it goes, so it
used to search all your sessions for every message, even "hi". Now one quick call decides
first: a question about your work (a session, a mission, a project, what happened, what needs
you) still searches; a question about how BattleLab itself works goes to the
[manual](#ask-hq-how-battlelab-works); anything else (greetings, "which model are you?", a
summary of what you just discussed) is answered straight away. When unsure, it searches. The search line says
what it searched: "Searching 3 matching sessions and your recent ones…", or "Searching your
recent sessions…" when nothing matched by name.

Settings → AI → **HQ** → Question routing:

| Setting | Default | What it does |
|---|---|---|
| Search your sessions only when a question needs it | on | Off: every message searches, as before. |
| Model for question routing (in HQ models) | Inherit | The deciding request only. Inherit follows the enclosing call, otherwise Endpoint & model. |
| Thinking for question routing (in HQ models) | Off | The deciding request only. Inherit follows the enclosing call, otherwise Endpoint & model; Auto uses provider policy. |

If HQ sits on *AI busy · waiting…*, its model server is full. Choose a **Second model** in **HQ
models** and HQ asks that one too after 15 seconds.

HQ's answers use the Typed turns or Calls row in **HQ models**. A typed-only choice does not
change what question routing inherits.
With an endpoint that does use tools, HQ decides by itself whether to search, and these
settings change nothing.

::: info Verified against
`src/agent_sessions/needs_you.py § ROWS_MAX, KINDS, build`; `src/agent_sessions/work_recap.py § SESSIONS_MAX, INPUT_MAX, ENTRY_TEXT_MAX, ENTRIES_MAX`; `src/agent_sessions/routes/pulse.py § EDIT_TEXT_MAX, build_needs_you`; `src/agent_sessions/needs_you_dismissals.py § KEEP_S`; `src/agent_sessions/prefs.py § PULSE_WINDOW_*, _SESSION_REVIEW_DEFAULTS`; `src/agent_sessions/needs_you_notify.py`; `web/src/components/ask/` (`AskSidebar.tsx`), `web/src/routes/Dashboard.tsx`; `src/agent_sessions/hq_contacts.py § CONTACTS`; `web/src/components/hq/` (`contacts.ts`, `useHqContact.ts`, `HqPortrait.tsx`); `src/agent_sessions/pulse_chat.py § ask_events, _prefilter_hits`; `src/agent_sessions/ask_orchestrator.py § _route, _no_tools_turn`; `web/src/components/ask/hqHints.ts § HINTS, pickHints, recordShown`; `src/agent_sessions/docs_index.py § CHUNK_MAX, SEARCH_MAX, resolve_root`; `src/agent_sessions/ask_docs.py § ROUTED_HITS, ROUTED_CONTEXT_MAX, NOT_COVERED`; `src/agent_sessions/prefs.py § HQ_ROUTE_DEFAULTS`; `web/src/routes/HqRouteSettings.tsx`; `src/agent_sessions/hq_usage.py § usage_from, record, snapshot`; `src/agent_sessions/review.py § _post_chat`.
:::
