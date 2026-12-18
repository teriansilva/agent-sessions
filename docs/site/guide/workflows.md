# Workflows

A **workflow** is a job BattleLab does for you on a schedule: an agent starts, does the work in
its own folder, and you read the result. You pick one, answer a few questions and confirm once.
There is nothing else to set up first.

Three workflows ship with BattleLab:

| Workflow | What it does |
|---|---|
| **Keep a report up to date** | Researches a topic on the web and updates one report with its sources. |
| **Watch a price** | Checks products or pages, keeps the price history and marks price drops in its report. |
| **Reviewed research brief** | Prepares a research mission on a schedule: one specialist drafts with sources, a second reviews. You approve each run before any agent starts. |

## The gallery

**Workflows** lists the ready-made starting points. Every card names the building
blocks its setup creates, for example *Automation, Prompt template, Specialist, Skill*, and says
how many of your automations were set up from it. **Something else** at the bottom takes a
sentence for [HQ](#ask-hq-instead), and links to a new automation and a new prompt template: a
workflow is nothing more than those blocks, put together for you.

The setup form says under each question where your answer is kept (a template variable on the
automation, or the automation's schedule), and **What this sets up** lists every object the one
confirmation creates or uses, with the place you open it afterwards. The same cards and the same
form are the last step of first-run setup and the picker after New project.

## What a workflow is made of

A workflow is not a thing of its own. Setting one up creates ordinary building blocks, each in
the place where you would have made it yourself:

| Block | Where it is | What it holds |
|---|---|---|
| An **automation** | Workflows → Automations | The schedule, the agent, the folder, the limits and your answers (as the values it sends). |
| A **prompt template** | Library → Prompt Templates | The instructions, with one variable per question. |
| A **project** with its folder | Projects | Where the agent works. Not created when you choose a folder yourself. |
| A **specialist** (only *Keep a report up to date*) | Library → Specialists | The role each run works as: the **Researcher**, on the agent you picked. |
| A **skill** (only *Keep a report up to date*) | Library → Skills | `research-with-citations`: the method the Researcher brings (steps, cross-checking, citing). |

*Watch a price* is exactly an automation on a schedule and a prompt template. A specialist or a
skill would add nothing to it, so none is created.

*Keep a report up to date* also runs as the **Researcher**, because how to research is worth
keeping in one place: the skill holds the method, the prompt template holds only this report's
task. Before you confirm, the setup tells you which of these it will do:

- **Create** the Researcher and add the skill, when you have neither.
- **Use the skill you already have**, unchanged, when your Library holds a skill called
  `research-with-citations` (for example from [Web research](/guide/web-research)). Yours is never
  overwritten.
- **Use the Researcher an earlier setup made**, as it is now, when you set this workflow up a
  second time on the same agent. Your edits to it are kept.
- **Set it up without the specialist**, and say why, when the agent you picked cannot run one or
  that Researcher is archived. The workflow then is an automation and a prompt template, like
  *Watch a price*.

Removing a workflow never removes the specialist or the skill.

Everything is yours to change afterwards. The workflow's page links to its automation and its
prompt template, and the automation's own page lists every block it uses under **Building
blocks**, each with **Open**. That list is shown for an automation you built by hand too.

**Editing the prompt template:** open it in Library → Prompt Templates and save. The automation
that uses it then waits for your approval before its next run: it shows you the new text, and
you approve it on the workflow's page (**Needs your confirmation**) or on the automation's. The
template's editor says which automations a save concerns.

A workflow you set up before this existed keeps its instructions as text on its automation. It
runs and changes as before.

## Set one up

On a fresh install, [first-run setup](/start/first-login#first-run-setup) ends with this same
form: its last step lists the workflows and sets one up. Afterwards:

1. Open **Workflows → Add a workflow** and pick one.
2. Answer its questions: what it is about, and how often it should run (every hour, every day or
   every week, at a time you choose).
3. Read **What it will do**. These lines come from BattleLab, not from the workflow: the folder it
   creates, the agent it starts, the schedule and the limits.
4. Choose **Set up and run now**.

BattleLab creates a project with its own folder, the schedule, and starts a first run so you see
a result straight away. Clicking twice sets up one workflow, not two.

Under **Advanced** you can choose the agent (when more than one can run unattended) and switch the
first run off.

## Right after creating a project

**New project** ends in a list of the workflows that fit the new project's folder. A workflow set
up there runs in that folder, as described under the next heading, and the form does not ask where
it should run. See [Creating a project](/guide/projects#creating-a-project).

## In a folder you choose, without a project

**Where should it run?** has two answers. **A new project** is the default and needs nothing more.
**A folder, no project** lets you pick a folder inside your projects folders, for example a
repository you already work in:

- No project is created, and BattleLab creates nothing in the folder at setup.
- The session starts in that folder, so the agent can read what is there.
- The workflow keeps its own files (its report, its history) in a subfolder,
  `workflows/<name>-<id>/`, so several workflows can share one folder.
- The folder is where the session starts. It does not confine the agent: a tool you allow can
  reach files outside it.

A folder outside your projects folders is refused, with a link to where you choose them. The
workflow's page then reads "Runs in … (no project)". Remove keeps the folder and everything in it.

## What you need

- **An API agent that can start unattended.** A workflow starts a session with nobody at the
  keyboard, so it needs an agent that runs through BattleLab's API runtime and is signed in. See
  [Agents](/guide/engines).
- **A projects folder.** BattleLab creates the workflow's folder inside your first projects
  folder. See [Projects](/guide/projects).

When one is missing, the setup page says which and links to where you fix it. Nothing is created
until both are there.

## When the agent cannot work

A run can start and get nowhere: the agent has used up its plan's limit, or it is signed out. The
workflow then says **The last run made no report: its agent stopped with an error**, quotes the
line the agent gave (for a usage limit, that line says when it resets), and you get one
notification. Nothing is retried on its own before the next scheduled run; choose **Run now**
once the agent can work again.

## Tool permissions

A workflow's session **asks before it uses a tool**, like a session you start yourself. A run
that asks waits for your answer: the workflow says **A run asked to use a tool and waits for your
answer**, with **Open session**. A request nobody answers within ten minutes is refused for you
and the run ends there, usually without a result, so a run never waits forever. The workflow
then says that a request was refused, and you get one notification.

Both bundled workflows search and read the web, so their first run asks. Start with the first run
(or **Run now**) while you are there and answer in the session. When a request offers an
**always** answer for this project, choosing it lets later runs, including the scheduled ones,
use that tool without asking. That is your choice per tool; BattleLab never makes it for you.

The bundled workflows never switch permission prompts off by themselves.

## A workflow that runs a mission

**Reviewed research brief** is a *mission* item. It installs nothing: it is one automation over a
[playbook](/guide/playbooks) you already deployed.

- **What it needs.** A project that has the playbook **Research brief** deployed, and specialists
  in your pool that fit the playbook's steps. Until then its card says **Needs setup first** and
  the setup page links to **Library → Playbooks**. A project that has the playbook and cannot
  start it is named with the reason.
- **What you answer.** How often, and, when more than one project has the playbook, which one.
  There is no folder, agent or specialist to choose: those are the playbook's and its team's.
- **What it sets up.** One automation that runs the playbook on your schedule. **What this sets
  up** lists the playbook, each specialist of the team and the project as *yours already*.
- **What a run does.** Each run prepares a mission with its plan and team and then waits. No
  agent starts until you approve it on the mission's card. The research question and the
  audience are the playbook's own inputs, set where you deployed it.
- A change to the playbook, its deployment or a specialist of the team makes the automation ask
  for your approval again, like any other automation that runs a playbook.

## After setup: it is an automation

Setting a workflow up creates an ordinary [automation](/guide/automations), and confirming takes
you to that automation's page. There is no separate list of workflows and no workflow page: you
watch it, change it, pause it, run it and delete it where every other automation is, under
**Workflows → Automations**.

The automation's page shows:

- **Made from** the gallery item it came from.
- Its **building blocks**, each with a link into its own editor: the prompt template that holds
  the instructions, the specialist and its skills, the project.
- Its runs, with the agent's own one-line summary of each and a link to the session.
- **A run is stopped after N minutes** when it has a run limit.

## What it tells you

A workflow uses the bell and your device notifications: when a run fails, when it pauses itself
after failed runs, when a run is stopped at its time limit, and when its session needs an answer
from you. A run that finishes leaves one quiet row and sends no push. Every one of them names the
workflow. See [Notifications](/guide/notifications#what-a-workflow-tells-you).

## Limits

Every workflow has three limits, shown before you confirm:

- **Runs a day.** Further runs that day are skipped.
- **Failures in a row.** After that many it pauses itself and tells you.
- **Minutes per run.** A run still going after that is stopped.

Tokens per run are not limited. They are the limits of the
[automation](/guide/automations) it sets up. Runs a day and failures in a row are changed in its
editor; the minutes per run are shown on its page and stay as set up.

## Change, pause, delete

All three are the automation's own controls.

- **Change** it in the automation's editor: the schedule, the folder, and the values of the
  prompt template, which are the answers you gave. The instructions themselves are the prompt
  template; edit them under **Library → Prompt Templates**. An edit that lets a run do more than
  you agreed to waits for your confirmation, like on any automation.
- **Pause** stops new runs until you **Resume**.
- **Delete** asks what to delete. The automation goes, so no new run starts. Its project, folder,
  files, sessions, reports, specialist and skills are **kept**. The prompt template is kept too,
  unless you tick the box to delete it with the automation; that box is offered only when no
  other automation uses the template. A run in progress is not stopped: open its session to stop
  it.

### Workflows set up before this

A workflow you set up with an earlier version keeps running: it was already an automation, and
BattleLab now shows it as one. Nothing was deleted and its schedule, folder, permissions and run
limit are unchanged. An old link to its workflow page opens its automation.

If it was set up before instructions were prompt templates, its instructions are still plain
text on the automation. Its page offers **Move the instructions into a prompt template**: you
read what will change, confirm once, and the message a run gets stays the same. Until you do, it
keeps running as it is.

## Ask HQ instead

[HQ](/guide/hq#workflows) can set a gallery item up from a sentence: "watch the price of this
graphics card every morning". HQ picks the item that fits, fills in your words as its answers and
shows a card.

The card is the same confirmation as the setup form's. It shows the answers, **What this sets
up** (every building block, new or yours already) and **What it will do** in BattleLab's own
lines (the folder, the schedule, the limits), and nothing is set up until you choose **Set up**
on it. HQ can't confirm it for you, whatever its Authority setting, and it can't be confirmed by
voice on a call. If something changed between the card and your tap, the card says nothing was
set up and you ask again.

For *Reviewed research brief* HQ names one of the projects that have its playbook deployed, and
the card says that each run prepares a mission you approve before any agent starts.

If HQ read text from a session, a file or a connector earlier in that conversation, the card says
**Check the answers** above them: they may come from that text and not from you.

After the setup the card links to the automation. To change it, ask HQ about the automation, its
prompt template or its specialist, or open them yourself.

### Something else

Under the items in the gallery there is **Something else**. Write what you want done in a
sentence and choose **Ask HQ**. HQ opens with your sentence and proposes the item that fits on a
card, or tells you plainly that none fits yet. It doesn't invent a gallery item; when none fits
it can help you build an [automation](/guide/automations) by hand. This needs an AI endpoint
(Settings → AI); without one the entry says so and links there. The same entry still links to a
new automation and a new prompt template, for putting the blocks together yourself.

## If setup is interrupted

If BattleLab restarts during setup, the link you were sent to shows **The setup is not finished**
with what already exists. **Continue setup** picks up where it stopped and creates nothing twice. **Discard this setup**
gives it up instead: an automation it already made is deleted, and its project, folder, files
and prompt template are kept.

If the restart happened while the first run was starting, BattleLab may not know whether it
started. It says so and does **not** start it a second time by itself. Check the automation's
runs, then choose **Run now** if you want one.

## The Workflows section

**Workflows** is a section of its own in the top bar. Its menu has two entries:

- **Workflows**: the gallery.
- **Automations**: what a workflow is made of. **Webhooks** is a tab of that page, and the list
  of [actions](/guide/actions) is linked from the automation wizard.

What a workflow's run published is under **Library → Reports**, with everything your sessions
published. A report can be any file or a whole static site; agents and the API call it an
*artifact*. **From workflows** and **From sessions** filter the list by where a report came from,
and a report a workflow's run made names that workflow and links to its automation.

No address changed when Automations moved out of Library, so bookmarks and the links in
notifications still open the same pages, and an address of a workflow you set up opens its
automation.

## How it relates to automations

A workflow is a gallery item, nothing more. Setting it up makes a project (or uses a folder you
chose), a [prompt template](/guide/templates), where one fits a specialist with its skill, and
one [automation](/guide/automations) that starts a session with that template. Afterwards those
are ordinary objects you edit like any other. Workflows exist so that you don't have to build
the automation yourself.
