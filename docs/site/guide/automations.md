# Automations

An **automation** does one thing for you without you starting it. What decides when it runs is
its trigger: a schedule, you pressing **Run now**, or a [webhook](/guide/webhooks) delivering an
event. It can start a session, send a
message to a session, tell HQ, run a playbook, or (on a schedule or Run now) start a mission.

You find them in **Workflows → Automations**; **Webhooks** is a tab of the same page. Every automation is created and changed in the same
**wizard**: five short steps, each one screen on a phone. Advanced options are folded away until
you open them.

## The five steps

### 1. When

Choose when it runs:

- **On a schedule.** Once at a set time, every N minutes or hours, daily, weekly or monthly, in a
  time zone you choose. Every minute is the shortest schedule. Runs missed while BattleLab was
  down are collapsed into one catch-up run.
- **When a webhook delivers.** Pick a webhook from **Workflows → Automations → Webhooks**, or choose
  **+ New webhook…** to make one. You come back to the wizard with your answers kept and the new
  webhook picked. The webhook's address and last delivery are shown below the list.
- **Only when I press Run now.** Nothing runs on its own.

### 2. Which events

Only for a webhook. A schedule and Run now have no events, so the wizard skips this step and says
so.

- **Presets.** Once the webhook has received a delivery, BattleLab recognises common events from
  its fields and offers them, for example *PR opened or pushed (drafts skipped)*, *Issue opened or
  edited* or *Review submitted*. Choosing one copies its conditions into the automation, so a later
  BattleLab update never changes what an enabled automation acts on.
- **Every signed delivery.** With no conditions, every delivery starts it.
- **Advanced: your own conditions.** Pick a field of the last delivery (or type one, like
  `pull_request.draft` or `labels[].name`), an operator and a value. The operators are *is*,
  *is not*, *is one of*, *contains*, *is yes*, *is no*, *is present* and *is absent*. All
  conditions must hold; there are at most 8, and nothing else (no expressions). *Is one of* takes
  one value per row (**Add a value**), so a value may contain a comma. Each value is read as its
  own type, the field's by default: `4` for a number field, *yes* or *no* for a yes/no field.

If the webhook has had **no delivery yet**, BattleLab can't offer presets. Send a test delivery
from your service and choose **Check again**, or set your own conditions under Advanced. A sender
BattleLab doesn't recognise gets Advanced only.

Conditions read the delivery's signed body, never its headers. A field that wasn't in the last
delivery is flagged in amber: the condition may never match.

### 3. What

Choose what it does from a short, searchable list: the same actions the full list shows (**See all actions** under the picker opens it in a new tab)
(see [Actions](/guide/actions) for what each effect class means). The list holds only what the
trigger from step 1 can start:

- **Start a session**: an agent, a folder and a first message. The model is the agent's default.
  **Permission bypass** and **Close the session when it's done** are under *Model, permissions and
  closing*. Turning either on asks for your consent again.
- **Message a session**: types into a session that is already running. If it isn't running then,
  the run is refused and recorded.
- **Start a mission**: only on a schedule or Run now. HQ drafts the mission in the project you
  choose.
- **Run a playbook**: starts one mission from a procedure of the playbook deployed in a project.
  See [Run a playbook](#run-a-playbook) below.
- **Tell HQ**: puts a message in your notifications (the bell), from any trigger. HQ sees that a
  message from this automation arrived, and may write its usual line about it. HQ never sees what
  the message says or what a delivery contained, and it never acts on the message by itself. The
  bell shows the message on one line (a long one is cut short); the run history keeps all of it.
  A template with a secret can't be used here, because the message is shown in your
  notifications.

The wizard offers **API agents** for new automations: *Start a session* lists the API agents that
may work unattended, and *Message a session* lists API sessions. An installed API agent that isn't
cleared for unattended work yet is named under *Why aren't other agents listed?*. The server's rules
are unchanged, and so are existing automations on a terminal agent or session: they keep their
target, labelled, and still save.

The message is plain text or a [template](/guide/templates). With a template, each of its fields is
either:

- a **fixed value** you type now, or
- **from the delivery** (webhook only): pick a field of the delivery and the type its value must
  have: a number, a choice from a list you give (one allowed value per row), a short plain text
  (up to 200 characters), or yes / no.

If a delivery's value doesn't fit its type, that delivery is refused, nothing starts, and the run
history names the field. A field the last delivery had with another type is shown as a problem
before you can go on, for example "pr_number is a number; pull_request.title is text". A field
from your variable library, or a secret, can never come from a delivery.

### 4. Limits

One line shows the limits, for example "one run at a time · at most 48 runs a day · pauses after
3 failures in a row · runs until you turn it off". Open **Change the limits** to set:

- what happens when the previous run is still going (skip it, or run up to N at once);
- the most runs per day;
- how many failures in a row pause it;
- a date it stops on.

You decide how high these go, and you can have any number of automations. For unusual values
(more often than every 5 minutes, more than 288 runs a day, more than 3 at once, more than 20
failures) the step says what that costs. Often it is your agent's plan: each run that starts an
agent uses it. Runs beyond the [session limit](/guide/settings) wait for a free slot. If the
schedule comes up more often than the runs per day allow, the step says that too.

### 5. Review & enable

Name it and read the summary. **Save** stores it **off**: nothing runs yet. Then
**Enable…** shows everything it may do on its own, in BattleLab's own words, and you confirm it.
If you later change something that widens what it may do (a new target, bypass on, other events, a
new value from the delivery, a different schedule, a higher limit), saving asks for your consent
again. Until then it keeps the scope you approved.

## Run a playbook

**Run a playbook** starts one mission per run from one procedure of the
[playbook](/guide/playbooks) deployed in the project you choose. Pick the project and the
procedure. The wizard shows the team your specialist pool gives that procedure, one specialist
version per agent step, and what each run's plan covers. The consent in step 5 shows the same
plan a mission's own approval card would show.

What you approve is pinned. If the playbook, its deployment, a specialist on the team or its
equipment changes later, the automation asks for your approval again before anything runs. If
your pool would now give another team, the wizard says so and keeps the team you approved until
you press **Use the pool's team**.

**Who approves each run.** Each run prepares the mission, its plan and its team, and then waits:
no agent starts until you approve that mission's plan on its card in Missions. You can
choose **Unattended** instead. Then each run approves
the plan itself, under a standing consent that ends with the automation's expiry, which you must
set in step 4 to at most 30 days ahead. Turning the automation off, changing it, deleting it or
letting it expire withdraws that consent: no further step starts. A session that is already
running keeps running until you stop it.

This works with a schedule as well as with a webhook. To rule out unattended runs on a whole
install, start the server with `AGENT_SESSIONS_SORTIES_UNATTENDED=0`. Either way, the playbook's operator steps, such as a merge, stay yours.

**Skip permission prompts.** Off, a run's agents ask before using a tool, and a request that no saved
rule allows waits for you. On, nothing stops them before they delete, send or spend something with
their tools. It is this automation's own choice: your default for new sessions and missions doesn't
reach it. Turning it on asks for your approval. Turning it off reaches every agent of its missions
that has not started yet; switch one that is running in its own session. **Start a mission** has the
same choice, for the mission HQ plans from it. An agent that can't skip prompts asks either way.

**One run per item.** With a webhook from the list, a run can be about **one pull request** or
**one issue**. You write the repository addresses an item may come from, one per line, and name
the fields of the delivery that hold the repository address, the number and (optionally) the
revision. A delivery for any other repository starts nothing. An item has at most one run going:
an event for an item whose run is going is skipped and recorded. **Runs per item, ever** (1 to
20, 4 by default) caps how often one item can start a run. For a pull request, a procedure's
branch variable can take the pull request's head branch: BattleLab looks the number up itself
among the open pull requests of the repository the procedure was reviewed for, so no text from
the delivery reaches the plan.

**Events that only wake a run.** Some events should never start a run but matter to one that
is going: a review that was just submitted, a check that just finished. Under *Events that only
wake a run* you add conditions for them. An event they all hold for starts nothing, whatever
step 2 says. If a run is going for its item, that run's mission looks at its evidence again a
little sooner than it would have; if none is, nothing happens. A new push to an item whose run
is going wakes it the same way.

**Who closes each mission.** A finished mission waits in review until you close it. Choose **It
closes itself** and the mission closes without asking you, but only once it is in review with
every check met, every step of its plan done and nothing waiting for you, and only while the
automation is on and unchanged since that run started. A step the playbook gives to you, such
as a merge, keeps the mission open until you have done it. A mission one of whose checks is a
judgment by HQ rather than a check that can be measured always waits for you. You can reopen a
mission that closed itself.

The automation's page lists the **Items** it ran for. If a run was interrupted before BattleLab
knew how far it got, its item says so and nothing is started for it again, by a retry or by a
new event, until you have looked and press **Allow it again**.

## Close a session

**Close a session** ends the session one of your automations started, when a webhook says the work is
out: for example when your reviewer account posts its review.

- **When** it runs: a webhook, with at least one event condition, such as *review.user.login is
  reviewer*.
- **Sessions started by**: the automation whose sessions it closes. It must start sessions from a
  webhook, run once per something, and take those values into its first message.
- **For the same item**: the values that must be equal, such as the repository and the number. The
  commit is optional and only narrows. A review event doesn't say which commit was reviewed, so without
  it a finished session for a newer commit is closed too.

Only a finished session is closed: it is archived, its transcript is kept, and a process it left running
is stopped. While its turn still runs it is waited for up to 2 minutes. A longer turn, work its agent
reports, an open request, or a message someone sent keeps it open, and the run says why. If no session
matches, nothing happens and nothing counts as a failure.

## The automation queue

A step that starts a session never fails because the machine is busy. When the session limit, the
specialist pool or the specialist's own capacity is full, the run is **Queued for a free slot**,
shown in grey with its place in line ("since 21:14 · 2nd in line"), and starts on its own as soon as
a slot frees, oldest first across all your automations. The Automations page shows how many steps
are waiting. A queued step:

- counts once toward its automation's runs per day, and never toward the failures that pause it;
- is skipped if you turn the automation off, pause it, change it or it needs your approval again
  while it waits;
- fails with "no free slot for 6 h" if it waits that long (one notification, and the automation
  keeps running).

A webhook delivery that arrives while its automation is already running as many sessions as it may
waits in the same queue instead of being skipped. A schedule that is still running skips its next
slot as before. Messages to a session, messages to HQ and plugin actions start nothing, so they never
wait for a slot. Part of each limit is reserved for automations: see **Reserved for automations** in
[Settings](settings.md) and on [Specialists](specialists.md).

A step also waits, as **Waiting to try again**, when something it needs to start can't be read right
now, for example because an update is writing to BattleLab's data. BattleLab tries again on its own,
the delivery is kept, and nothing counts as a failure.

## Moving between steps

**Next** waits until the step is complete and says what is missing. **Back** keeps your answers. On
a computer you can also jump to any step you have completed from the list on the left. If you leave
with unsaved changes, BattleLab asks first.

## Building blocks

An automation's page lists the things it is put together from, each with
**Open**: the [prompt template](/guide/templates) it sends with the values it fills in, the
specialist it runs as and that specialist's skills, the playbook it runs, its webhook, and its
project or folder. The list is read from the automation's own settings every time, so it is
there for any automation. One that a [workflow](/guide/workflows) set up also says **Made from**
that workflow gallery item. A block that was deleted is still named, without a link.

## See it as a flow

**Flow** on an automation's page draws it as one picture: what starts it, what it does and, when
it runs a playbook, the mission with its steps. An arrow means "runs after". A dashed arrow is
where work can go back, with its condition and how often.

- **Show** picks what you see: what a run would do now, or one of the newest runs. A run shows
  each step's state, the same as its mission's page. While it is going, the picture is read again
  every two seconds.
- **A step at work** has a coloured frame. A dot runs along the arrow that led to it: the dashed one
  when the work was sent back. With motion set to Reduced or Off, or your device asking for less
  motion, only the frame shows.
- **A step that waits** says what it waits for.
- The canvas opens at the step at work, or at the start.
- **What happened** lists the run's events, newest first, up to 200. Select one to go to its step.
- **Canvas** and **List** hold the same content. A phone opens with the list.
- **Hide steps** folds a mission to one part.
- Select a part to see why it waits and to open its session, mission, specialist or settings.

**Open agent** on a step opens its agent beside it, joined to the step by a line. It is the same
session as on its own page: write to it, answer its permission prompts, interrupt it or look at its
files. The mission keeps the session.

- Open as many as your window limit on the map allows. At the limit nothing is closed for you: close
  one, or open the full session.
- **Arrange windows** puts them side by side, **Close windows** closes them all.
- A window stays open, with what you typed, while you look at the list or another run. It closes
  when you close it or leave the page. The map's own windows are not changed.
- If the step goes on in a new round, the window stays on its session and offers the new one.
- On a phone the agent opens over the whole screen, one at a time.

**Edit** opens the same picture for changes:

1. Pick another part under **What starts it** or **What it does**, or drag it onto the canvas. It takes
   the place of the one there. On a phone, press **Change start or action**.
2. Click the start or the action to fill in its fields. They are the same as in the step-by-step editor.
3. Press **Save automation**. You see what changes before anything is saved. If the automation is on
   and would be allowed more than you approved, you choose: allow it, or save it switched off.

**Undo** and **Redo** work until you save. The steps of a playbook are changed on
[that playbook's canvas](/guide/playbooks#what-starts-it), which can also change what starts it.

## Running and history

**A run's time limit.** An automation a workflow set up stops a run that is still going after a
set time (45 minutes for *Keep a report up to date*, for example), and its page says so. The
limit is kept when you edit the automation. It is not part of what you approve: it only ends a
run. A limit needs **Close the session when it's done** on an automation that starts a session;
turn that off and the limit goes with it.

**Deleting.** Delete says what stays: the prompt template, specialist, skill, project, folder
and every session and report its runs made. For an automation a workflow set up you can tick
**Also delete its prompt template**, offered only when no other automation uses it. BattleLab
checks again at the moment it deletes and keeps the template if anything else uses it by then.

The automation's page shows its runs, newest first, including the ones that didn't run and why.
**Run now** runs an enabled schedule or Run-now automation at once. A webhook automation has no Run
now: only a delivery starts it.
