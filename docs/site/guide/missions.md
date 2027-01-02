# Missions in HQ

Open **HQ → Missions** from the HQ menu in the top bar (on a phone, from the section button's **Go to** sheet).
Home, Missions, [Notifications](/guide/hq#notifications) and
[Projects](/guide/projects#project-administration-hq-projects) are views of HQ, each its own
page. Existing `/mission?m=<id>` and `/pulse` links still open the same
console; `/mission/<id>` is also accepted.

HQ’s Missions view answers one question: **what needs me right now** — and then lets you do something
about it without opening a terminal.

It is the `/mission` route (`/pulse` redirects there), and it used to be a dashboard: a grid of session cards, a "state of your
work" banner, and a separate Ask box. That told you what mattered and then handed you off to a
terminal to act. The console replaces all three with a shape you already know — a rail of missions
on the left, one thread in the middle, and the mission's own detail beside it. Ask (now HQ) was not folded
into the console: it is the [HQ](/guide/hq) sidebar, opened from the icon beside the notification
bell on any page.

## A mission is the unit of work

A **mission** is an objective list, a state, one or more sessions, and an ordered event log, kept
in its own database. It is what turns "I have eleven sessions open" into "I have three pieces of
work, and one of them is waiting on me".

Missions have a small lifecycle, and the console only ever offers you the transitions the server
actually allows:

| State | Means |
|---|---|
| `draft` | Started from an instruction. May not have a project yet. |
| `planned` | Decided on. Ready to begin — but nothing has been launched yet. |
| `dispatching` | Being started: the mission is acquiring the session it will run in. |
| `running` | Work is underway. |
| `review` | At least one objective is required, and every required one is met (or you marked it not required) — the console thinks it looks finished and is asking you. |
| `done` · `failed` | Closed. Can be reopened. |
| `abandoned` | Closed, and terminal in the strong sense — **not** reopenable. |

`abandoned` is the only one you cannot undo, which is why the console asks twice before it.

## Starting one

Entering Missions shows the missions list and, when no mission is open, the missions that need
you. There is no new-mission form: **New mission** — on the Missions page, in the rail, on the
Dashboard's **New** menu, or **Plan a mission here** at the end of the New project wizard — opens
**HQ** on a fresh conversation. An older link to `/mission/new` does the same. A conversation you
already had, and anything you were typing in the HQ sidebar, stay as they were.

### HQ plans every mission

Tell HQ what the mission should achieve. HQ asks for whatever it is missing — the goal, the
project — and then answers with a draft-mission card:

- the **project**, and the **flow** it applies — a deployed procedure from the project's playbook
  that fits the goal, or, when none fits (or the project has no deployed playbook), a procedure
  HQ writes for this mission;
- every **step** of that flow: who does it, and for an agent step its **role** — the skills it
  needs and its **minimum grade**. Approvals are your own steps.

Nothing is created until you confirm the card. Then the draft exists with its plan, the **Team**
card fills each role from your specialists, you approve the plan, and the approved steps start.
HQ never approves or starts anything itself. A flow HQ wrote is checked twice before anything is
written: when HQ proposes it, and again when you confirm (a skill removed from the Library or a
project setting that changed in between makes the card stale, and nothing is created).

Without an AI endpoint HQ can't answer; HQ's page says so and links to the endpoint settings.

### A draft with no plan

A mission created another way (through the API, or one an older version left unplanned) shows
**This mission has no plan** and a **Plan with HQ** button. It opens HQ bound to *that* mission:
HQ's card says **Plan this mission** and **Apply to this mission**, and confirming it adds the plan
to the same draft — its goal and history stay, and no second mission is created. A mission that
already has a plan is refused.

### Missions planned before HQ planning

Earlier versions planned a mission as one agent with one set of instructions. A mission that still
holds such a plan keeps it, read-only, marked **Legacy plan**, with its **Begin** — until it is
finished or archived. Those plans can no longer be edited, and new ones are never written.

There is no objective list to pick. With an AI endpoint configured, the orchestrator writes the
objectives from the mission's goal and the supervisor judges them (see
[Where objectives come from](#where-objectives-come-from) below).

### Which agents can run a mission

A mission runs on **API sessions** only: an agent's API client, never its terminal. Only API
clients that can hold a mission role and can start now are used, and every other agent is listed
with the reason it is left out. A terminal agent's reason names its API client to use instead, or
says none can hold a mission role yet. Today those are Claude's and opencode's API clients.

A legacy plan that still names a terminal agent is refused when you press **Begin**.

### Permission bypass

A mission's agents follow **Permission bypass for new sessions and missions** in **Settings ›
Agents › Defaults**. A project with its own setting uses that instead. It is on until you turn it
off, so by default a mission's agents don't stop to ask before using a tool.

- With it on, nothing stops an agent before it deletes, sends or spends something with its tools.
  Turn it off for a project where you want to decide those yourself.
- The setting is read when each agent starts. Changing it doesn't reach agents already running;
  you can switch one of those in its own session.
- With it off, the mission shows one card for a session that asks, and you decide each request in
  the session's own pane.
- An agent that can't skip permission prompts asks, whatever the setting says.
- A mission an automation started follows that automation's own **Skip permission prompts**, which is
  off until you turn it on there ([Automations](/guide/automations)).

The timeline records "permission bypass on" or "permission bypass off" for every launch.

## Adopting a session you already started

Work started from the sidebar is not orphaned. Adopt it from the session itself: on an API session,
the **⋯** menu on its sidebar row and the session pane's header offer **Adopt to mission**. A session
a mission holds carries that mission's tag in the sidebar, and **Filter by mission** narrows the
session list to one mission's sessions.

Only a session of an agent that can run a mission can be adopted (see
[Which agents can run a mission](#which-agents-can-run-a-mission)). A terminal session cannot be
adopted, so it is not offered there; the server refuses one with the API client to use instead.

A session belongs to at most one mission at a time. Adopting one another mission already holds
comes back with a refusal that **names the holder**, so you are told where it went rather than just
"no".

Once a mission holds a live session, **BEGIN** moves it to `running`. That path exists so a session
you started yourself does not have to pretend it was dispatched — the timeline should not contain a
launch that never happened. It is refused until the mission actually holds a session, because a
running mission with nothing in it has nothing to follow through on.

## The team — who does each step

When a mission's objectives follow a playbook procedure, each **agent** step names a role: the
skills it needs and, optionally, a minimum grade (Intern, Specialist or Senior). The **Team** card
on the mission shows who fills each one from your pool of specialists (Library → Specialists).

- **Assemble** picks, for every agent step without a specialist, the cheapest one that qualifies.
  Cheapest means the lowest grade that meets the step's minimum, then the most free capacity in
  this plan, then the specialist's id. The same pool always gives the same team. Each pick shows
  why, and up to three alternates that also qualified.
- **Qualifies** means the specialist has every skill the role names (by exact id), its skills are
  current in your library, it runs on a client that can hold a mission role, and its model is at
  least the step's minimum grade. A model you have not graded in Settings → Agents meets no minimum.
- **Change** on a step picks another specialist, or another model for this mission only, from the
  server's list. Entries that would not qualify are shown disabled, with the reason. A model below
  the step's grade is refused, and nothing is written.
- **A step left unassigned** says what blocked it. Assembly never breaks a rule to fill a role: a
  review that must be done by someone other than the writer stays empty rather than going to the
  writer.
- **Capacity never blocks a plan.** If one specialist would be needed more times at once than its
  capacity allows, the step says it will queue.
- **Grades are checked every time you look.** Remap a model in Settings and a step that no longer
  meets its minimum says so ("no longer qualifies"). Approval will refuse it until you change it.
- **HQ can do the same**, in conversation ("put the review on Sonnet"). It reads the team and the
  lists, and proposes a change as a card you confirm. A change that would not qualify is refused
  to HQ right away, with the same reason, and never becomes a card. HQ cannot approve or launch
  anything.

Nothing on the Team card starts an agent.

## Plan approval — one tap for the enumerated plan

Under the Team card, the **Plan approval** card lists, in plain words, what approving the plan
would cover: each agent step's specialist and version, its model and grade, how many times it may
run (a rework round adds runs), the equipment each project offers its agents, and the bounds. It
also says what is **not** covered: anything irreversible, outward, about money or credentials, and
the playbook's own operator steps, still come to you every time.

- **Approve plan** approves exactly that plan revision. The card sends the revision and a digest
  of what it showed; if anything changed in between, the server refuses and you read it again.
- **Every launch and every gate checks the approval again.** A newer specialist version, an
  archived specialist, a model that is no longer offered, a re-deployed playbook, a change to a
  project's equipment, or a grade that fell below a step's minimum makes the approval **stale**.
  The card shows each change as old → new. Nothing is swapped in silently.
- **A rotated secret value is not a change.** The next session gets the new value. Turning a
  secret's agent access off is a change, and it takes effect at once.
- **Grades are never stored on an approval.** Re-grade a model in Settings → Agents and the same
  approval is in force again.
- **Revoke approval** at any time. A session already running keeps running; Stop is always yours.
- **Standing consent** lets an automation start the mission from your approval without asking
  each time, within the server's scope lines, for 1 to 30 days (7 by default). Any change to the
  plan voids it; you can revoke it at any time. Approving or importing a plan never creates one.
  The one automation that uses it is an unattended [Run a playbook](/guide/automations#run-a-playbook)
  run.

HQ cannot approve a plan, give consent or revoke either.

**Once you approve, HQ starts the steps.** Each agent step of the approved revision starts, on its
approved specialist, as soon as it is ready, after the approval is checked again. The Steps card
says so ("under your approval"), and each run says who started it.

- **A launch the approval refuses starts nothing**: no session, no reservation. The step reads
  **refused**, with what changed (old → new), and you are asked once per change. You get one
  notification for it, whether or not the mission is open; it goes away when you approve again, revoke, or the
  step starts (by HQ or by your own Start step).
- **HQ starts each step once.** A step that has run, whoever started it (you or HQ), is not
  started again by HQ, even after you stopped it or its launch failed; start it again yourself.
- **Nothing starts while orchestration is off** (or its autonomy is off); the Steps card says so.
- **Ask me before this step starts** holds one step: HQ leaves it for your own **Start step**.
- **An approved alternate** starts in its pick's place only when the pick's client can't run it
  (out of usage, or not mission-ready). A full pool waits.
- **Rework.** When a review step asks for changes, the step it sends back to runs again as a new
  episode, in a new session, and so do the steps between it and the review, and the review
  itself. Any other step after it that already ran is left for you to start again; the mission's
  timeline names it. The card says "rework 2 of 3". The approval covers only the rounds the
  playbook allows; one more request starts nothing and asks you once what to do (keep it open,
  waive the review, or stop following it up), with a notification. You can still start the review
  step again yourself.
- **Tool requests in those steps** still ask you. If the plan changed since you approved it,
  allowing one is refused; declining always works. A plan can be approved again only before the
  mission runs: once it runs, stop the step or start the steps yourself.

## Steps — one session per agent step

Under the approval card, the **Steps** card lists every step of the plan. Each agent step runs in
**its own API session**, started from its specialist (its agent, model, effort and skills) in its
project's folder.

- **The flow.** With two or more steps, a picture of the plan sits above the list: one box per
  step in the plan's order (left to right; top to bottom on a phone), each with the same state
  word as its row. A dashed line is a rework rule: the evidence it turns on, the most rounds it
  allows, and the step it sends work back to. A step that is held, refused, failed or out of
  rework rounds has an orange edge and says why. With several objectives there is one flow each,
  in their order. Tap a box to go to that step's row; steps are started, held and stopped in the
  list only. **Hide flow** puts the picture away until you leave the page.
- **Start step** starts a step that is ready, when every step before it is done. The card sends
  the plan revision and the folder it showed; if either moved, nothing starts and you read it
  again. Its agent follows your [permission setting](#permission-bypass).
- **Two steps run at once** in a mission unless you change **Mission steps at once** in
  [Settings → Resources](/guide/settings). Each is a session and counts toward the session limit.
  Two steps that share a folder never run at the same time, even in different missions.
- **A step is done when its evidence is met**, judged as for any objective. Its session is then
  stopped once it is between turns, and the next step can use its folder.
- **Values between steps.** When the playbook says a step
  [passes values on](/guide/playbooks#pass-values-from-step-to-step), it is done only once they are
  there, and a later step starts with them in its instructions. If they don't fit, the card says so
  and the step doesn't start.
- **Stop step…** asks the step's session to stop. The step reads **stopped** only once the stop is
  proved; otherwise it reads **unknown** and keeps its folder until you stop it again. A session
  you detached, or one another mission holds, is never stopped.
- **Redirect…** sends one message into a running step's session.
- **Pause new steps** stops anything new from starting, including automatic nudges, until you
  press **Continue**. Running steps either finish their turn or are interrupted, as you choose.
  **Stop mission…** pauses and stops every running step. The mission stays open for you to close.
- **The budget.** A mission whose steps run has a budget of turns and time (60 turns and 4 hours by
  default). It counts the brief each step starts with and each automatic nudge. Your own messages
  don't count. It is an estimate in turns and time, never tokens or money. When it is used up the
  mission is **paused: budget**. Nothing new starts until you raise the cap, and the mission shows
  as needing you.

## Objectives — what "done" means, decided before the work

A mission carries an objective list, and the point is that it is written **before** the work rather than
argued about after. "The agent said it's done" is a report about one turn; an objective list is a
set of facts.

Objectives are written from your instruction when the mission is created — see
[Where objectives come from](#where-objectives-come-from). (Checklists, the operator-authored
template lists missions used to pick from, were removed.)

You can edit the list at any time: add, rename, reorder, remove, or mark one **NOT REQUIRED**.

That last label is deliberate and worth understanding. Marking an objective not required is a
decision that it did not *need* to hold — it is **not** a claim that it does. The console cannot
mark an objective met. Two things can: an **observation** (a probe the server ran) or a
**judgment** (the supervisor's independent reading, at or above your confidence setting, with the
evidence it quoted). A judgment can at most propose that a mission is finished; you close it. Both
are the next section.

### The four meanings of an empty list

A mission is created before its objectives exist, so an empty list is not evidence that there
are none. The pane says which case you are in: still being worked out, none proposed, could not be
produced, or genuinely empty.

## How an objective becomes met

Objectives are settled by **probes** — a read-only check the server runs. A probe is one of three
answers, and the third is the one that matters:

- **it holds** → the objective is marked met, with the fact that settled it kept on the row;
- **it does not** → nothing is marked; the supervisor has something to act on;
- **we could not look** → **nothing is settled.** The row keeps its last observed state, is shown
  as stale, and names the reason ("forge unreachable").

That third case is why a forge outage does not look like your work going backwards. An objective
nobody could check has not been shown to be unmet.

Probes that talk to a forge read through your forge [connector](/guide/hq#connectors) — the same
Forgejo or GitHub connector HQ reads through, chosen by the project's git remote (or, without a
checkout, the one picked in **Settings → AI → HQ → Mission checks**). With no connector for that
forge, or with its read switched off, they answer *unknown* with that reason rather than failing.
Repositories are named `owner/name`; a bare name is *unknown*, too. A connection set up in the old
Mission checks form is still read while no connector reaches its forge, and is marked as legacy. Probe targets can only ever come from text a person typed (on
missions created before checklists were removed, the checklist they used) — there is no path from
model output to an address the server will fetch.

### Judged objectives

Some objectives have no fact a server can fetch — *a finding is written down*, *every issue tagged
`type:bug` is closed*. For those the objective uses the **Supervisor judges** kind
(`supervisor_judged`; older configurations say `agent_judged`, which still reads correctly).

- **Who judges.** The supervisor, in a separate model call with its own prompt. The working agent
  is never asked whether it is done: its own "I'm done" is something the judge reads, never
  evidence.
- **What it reads.** The mission's instruction, the objective, and for up to three of the mission's
  recently active sessions (by transcript activity, not screen activity) the transcript tail and the
  live screen, plus a bounded view of the checkout's uncommitted changes to tracked files. A new,
  untracked file is listed by name and size only — its contents are never sent. Every source is
  labelled.
- **Evidence is checked, not trusted.** The judge must quote what it read. A quote is kept only if
  it appears word for word in the source it names and is at least 20 characters and three words
  long (for Chinese, Japanese, Korean or Thai text, ten of those characters instead of three
  words) — a single word matches almost anything; a "met" with nothing verifiable counts as *not
  judged*. A judgment belongs to the objective's exact wording — its title and its direction. If
  you rename an objective or change its direction, the judgment made about the old wording stops
  counting at once (it is kept as history), a judgment still in flight is thrown away, and the new
  wording is judged on a later pass. For an agent that keeps a transcript the screen is context
  only — a quote from the transcript or the diff is needed. Quotes are stored and shown as plain text, with credentials in
  URLs removed.
- **The threshold.** A judgment counts as met only at or above **Judge an objective met at or
  above** in [Settings → AI → HQ](/guide/settings) — **0.90** by default, and 0.90 is
  also the floor. The row reads **judged met (0.93)** with a `judged` tag, never *observed*; below
  the threshold it reads **judged not yet (0.62)**. **Show evidence** opens the quotes, the reason
  and when it was checked. Changing the threshold re-applies it to the judgments already made, on
  the next pass, without asking the model again.
- **It holds while the output is unchanged.** A judgment records a fingerprint of what it read.
  New session output marks it **stale** — it no longer counts — and a later pass judges it again
  while the mission is `running` (a mission in `review` is marked stale but not re-judged: the
  next move there is yours). Output that changes while the judge is still reading also counts as
  new: the judgment is marked stale at once. The
  live screen of an agent with a transcript is left out of that fingerprint, so a spinner or a
  clock on an idle session does not cost a new judgment.
- **Overruling it.** **Not met — judge again** (on the evidence, and in the row's ⋯ menu) puts the
  objective back to pending, and — on a mission in `review` — moves the mission back to `running`.
  The supervisor does not judge that same output again; it waits for new output.
- **Every objective gets its turn.** Required objectives are judged first, and within them the one
  judged longest ago (or never) goes first, so a mission whose output keeps changing still judges
  every objective in turn. Across missions, the supervisor checks every mission first and then,
  once every five minutes, hands out its judge calls across all the missions it checked in that
  time: the mission that was last judged longest ago (or never) goes first,
  and a mission that just had its turn goes to the back, so busy missions cannot keep a quiet one
  waiting. Every attempt counts as a turn,
  including one that failed — and so does a turn where there was nothing to read (no session
  output and no changes in the checkout): that mission waits 30 minutes before it is first in line
  again.
- **Unknown is never met.** An endpoint error, a timeout, a reply that breaks the contract, or
  evidence that does not verify leaves the row not judged, with the reason. With no AI endpoint
  configured a judged row says it cannot be judged, and never settles.
- **Cost.** At most two judge calls per mission per turn, six per five minutes across all missions,
  and six more per five minutes shared by the early readings of newly started missions; required
  objectives first, and
  none at all when nothing the judgment read has changed. Only a call to the model is counted: a
  mission with nothing to read, or nothing due, uses none of the six. A reply that breaks the
  contract, or evidence that does not verify, is not retried until the output changes; a timeout,
  an endpoint error or a missing endpoint is retried on the same output no sooner than 30 minutes
  later.
- **What a judgment can do.** Settle one objective. When every required objective holds, the
  mission is *proposed* for `review` at the next sweep (running missions are swept every 30
  seconds, so about half a minute after the verdict, once it has been checked against the output
  again), exactly as with observations —
  nothing is closed, no text is typed, no address is opened. Session output is untrusted, and an instruction hidden in it can
  push the judge towards "met"; that is why the most a judgment can do is propose review, and why
  the evidence and the overrule are one tap away.

## Follow-through — the part that nudges

The supervisor is what the console is *for*: agents stop on mundane things, a check goes red, a
session stalls, and nothing picks it up.

It runs on a timer over live missions — every 30 seconds for a running mission, every five minutes
for one in `review` — and does two things. The mechanical half always runs and costs nothing. The
model half is skipped entirely when nothing the session wrote has changed, so an idle mission is
free.

It does not wait for the timer when an agent stops. When a session a running mission holds comes to
rest — a permission or confirmation prompt settled on screen for a few seconds, or no output at all
for 20 seconds — the supervisor reads that mission within seconds, and a prompt only you can answer
becomes an escalation straight away. Reading often does not mean paying often: a session that is
still working is read by the model at most once every five minutes, a session that stopped is read
once for that stop, at most three model readings per session in any five minutes, and the checks
that call your forge or a web address keep their five-minute pace.

A mission that took a terminal session before missions ran on API sessions keeps it, for you.
HQ types nothing automatic into it any more: a nudge, an AI-written direction or a
menu answer for it waits in **Needs you** as a proposal you approve, whatever the autonomy tier.
Your own messages to it are sent as before.

Every objective shows why the supervisor is or is not acting on it:

| Board | Means |
|---|---|
| **READY** | It may nudge this next pass. |
| **WAITING** | A nudge is in flight, or its fate is not yet known. |
| **HELD** | You stood this one down. Quiet on purpose. |
| **SPENT** | The nudge budget for this episode is gone — it needs you. |
| **UNKNOWN** | The ledger could not be read. Not the same as "spent". |
| **MET** | Settled. |

The budget is per objective and resets when that objective's own state changes, so a mission that
makes progress gets a fresh allowance rather than being throttled by a run it has already left
behind. **STAND DOWN** silences one objective; it does not settle it, and the objective stays
visibly unmet.

### Directions

A nudge types your text, never the model's. By default that is the global nudge from Settings. An
objective can carry a **direction** instead: text you write for that objective on one mission,
such as `PR #{pr} checks are {checks} on {branch}. Open the failing check and fix it.`

- **Placeholders are a closed list.** `{pr}`, `{pr_state}`, `{checks}` and `{review}` come from
  that objective's own latest probe observation; `{repo}` and `{branch}` come from its probe
  arguments. An unknown placeholder, or one the objective's probe cannot fill, is refused when you
  save. Probe detail text, titles, the checkout's own branch and session content are never used.
- **Copied directions stay.** A mission created before checklists were removed may carry a
  direction copied from its checklist. It stays as it was: you can keep it, write your own, or
  clear it.
- **Never half-filled.** If a fact is missing, stale, or was observed for a different target or
  head, the nudge is held and the mission asks for you. It is not sent with blanks, and it does not
  fall back to the global nudge.
- **What was shown is what is sent.** A proposal records the exact text and what it is about: the
  objective, the probe target, and each fact's value, PR and head. If any of those has changed by
  the time it is approved or sent automatically, including an edit to the global nudge, it is not
  sent. A re-probe that finds the same facts changes nothing, so a proposal waits for you as long
  as its facts hold and are fresh. A nudge without a direction never goes stale on a re-probe.
- **Where you write one.** Use an objective's ⋯ → **Edit direction**. You can keep a copied
  direction (**Keep the copied direction**, only where there is one), write your own, or have none.
  Writing one opens a **Direction** field: tap a fact chip to insert a placeholder that objective's
  check can fill. The preview shows the text filled with example facts, and an unknown placeholder
  is refused there in the same words a save uses. Objectives with a direction carry a small
  *direction* mark.
- **What you approve is what is typed.** On Suggest, the decision shows **Will type**: the exact
  text, the facts it was filled with and when they were checked. The AI's *Why now* is kept
  separate. If the text is no longer true, the decision says **not sendable** and offers only
  Dismiss. The thread records a **Nudged** row for each nudge that was sent, with **Show text** for
  exactly what was typed, and a **Held** row for a nudge that was not.
- **Drafts from the AI.** For an objective without a direction, mission control may draft one from
  the session. It shows as a dashed **AI-drafted direction** card and, by default, waits for your
  tap. **Send as written** types exactly the text shown. **Edit** puts the text in
  that session's message box under the mission's **Context**, where sending it replaces the draft
  and it goes as your own message. **Dismiss** drops it. A draft you send counts against the
  objective's nudge budget like a nudge does; your own edited message does not.
- **The one exception, off unless you turn it on.** On **YOLO** only, **Let mission control send
  AI-written directions on its own** (Settings → AI → HQ) lets a draft the model rates
  at or above a threshold you set be sent with nobody reading it first. The threshold cannot go
  below **0.90**; below it a draft still waits for your tap. At most one such send happens per
  objective attempt, every send is announced as a notification ("sent automatically by mission
  control, without review"), and the thread row for it carries **Turn off AI-written directions**, one tap to switch the mode off.
  Leaving YOLO turns it off too. Confidence is the model's opinion of its own work, not a safety
  check — the settings page says so beside the switch.

When at least one objective is required and every required one is met or marked not required, the
supervisor proposes completion and **closes nothing** — it quotes the list back and the call is
yours. It lists the required objectives by how they hold — **observed** (a probe saw it),
**judged** (the supervisor's reading, with its confidence) and **waived** (you marked it not
required) — because those are different claims.

### Where objectives come from

"At least one" is the point. What a mission gets depends on whether an AI endpoint is configured:

- **With an endpoint**, the orchestrator writes the objectives from your instruction — at most six,
  each a concrete outcome — and every one of them is a required, **judged** objective. If it writes
  none it can use, the mission gets one instead: **Done as you instructed**, judged against the
  instruction itself. So the mission is measured, and it is proposed for review when the judgments
  hold. The model only ever chooses the wording of these objectives: it cannot give one a probe or
  an address, and the most a judgment can do is propose review. You close the mission, or drop any
  objective you do not want judged.
- **Without an endpoint**, no objectives are written for it: nothing on it is checked or required
  until you add your own, so it is unmeasured rather than finished, and it never proposes its own
  completion. You close it.

Objectives you add to a list later from the console are notes — the add row takes a title, not a
check.

## The timeline

Every mission keeps an append-only event log: your messages, the model's replies, decisions,
probes, state changes. It pages oldest-on-demand, and it is the answer to "what happened here".

## Archiving

Archiving a mission stops its agents and frees their terminals. It is **destructive of runtime,
never of history**: every transcript is kept, and UNARCHIVE brings the mission back. A live mission
has to be abandoned first, and the console says so before you confirm.

## The recent window

The session titles mission control shows come from cards built for each request, from your
sessions and their AI-review results. Building them makes **no model call** and nothing is cached
or scanned in the background.

**How far back to look** (Settings → AI → HQ → **Recent window**) sets the window the Needs you
list, the work recap and HQ use: 1–3 days, default **1**. Anything active in the last 24 hours
counts as recent. A pending decision on an older session still shows: it gets a card of its own.

There used to be a background session scan with a Fast / Slow depth and a **Scan now** button.
Nothing the scan wrote was shown anywhere except those titles, so it was retired. Its settings are
ignored if you still have them stored.

## Without an AI endpoint

The console still works. Missions, adoption, objectives, the timeline and approvals all run with no
model at all. What goes quiet is suggestion, recaps, progress judgements and **judged objectives** —
a judged row says it cannot be judged, and never settles — and the page says so rather than looking
broken. Completion proposals do not go quiet: when at least one objective is
required and every required one is met or marked not required, the supervisor moves the mission to `review` mechanically,
before any model call.

## On a phone

The mission rail is a drawer. There are no tabs: the mission's objectives and timeline sit behind
one **DETAILS** disclosure above the thread, and opening it never moves the thread or loses what
you were typing. The mission's own controls stay above the content.

## What moved, and what did not

The card grid and the "state of your work" banner are **gone**, not relocated. The Ask box was
relocated — out of mission control entirely, into its own section:

| Was | Is now |
|---|---|
| A session card in the grid | A mission row in the rail |
| The banner | The mission's own recap stream |
| The Ask box | The [HQ](/guide/hq) sidebar, opened beside the notification bell on any page |
| A session no mission owns | Adopted from the session itself — its row menu or its pane header |

Deliberately unchanged: the **terminal**, the **sidebar**, and the **per-session recap** — which is
more useful, not less, when one mission is driving several sessions. Jumping into a session and
typing at it directly is always available; it just stopped being the only way.

::: info Verified against
Commit `f5611f0` — `src/agent_sessions/missions.py § STATES, _ALLOWED, PROBE_KINDS, gate_tally, gates_settled, _op_add`;
`src/agent_sessions/mission_supervisor.py § NUDGE_BUDGET, assess`;
#1088 — `src/agent_sessions/mission_judge.py`; `src/agent_sessions/missions.py § PROBE_ALIASES, observe_objective, judgment_counts, _op_reject_judgment, INSTRUCTION_GATES_MAX`;
`src/agent_sessions/mission_objectives.py § propose`; `src/agent_sessions/prefs.py § ORCH_JUDGE_CONF_*`;
`src/agent_sessions/mission_probes.py`; `src/agent_sessions/prefs.py § ORCH_AI_DIRECTION_CONF_*`;
`src/agent_sessions/actuator.py § draft_auto_allowed, _announce_auto_direction`;
`web/src/lib/routes.ts § ASK_PATH`; `web/src/components/shell/sections.ts`;
`web/src/components/pulse/{NewMissionForm,MissionConsole,MissionRail,MissionObjectives,MissionThreadEvent}.tsx`;
`web/src/routes/OrchestratorSettings.tsx`; `web/src/routes/settingsTabs.ts`;
`src/agent_sessions/pulse.py § WINDOW_DAYS_*, RECENT_ACTIVE_S, build_cards, overview`; `src/agent_sessions/routes/pulse.py § get_pulse, _attach_pending`;
`web/src/routes/Pulse.tsx`, `web/src/routes/PulseSettings.tsx`, `web/src/components/pulse/`.
:::
