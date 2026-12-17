# Workflows

A **workflow** is a job BattleLab does for you on a schedule: an agent starts, does the work in
its own folder, and you read the result. You pick one, answer a few questions and confirm once.
There is nothing else to set up first.

Two workflows ship with BattleLab:

| Workflow | What it does |
|---|---|
| **Keep a report up to date** | Researches a topic on the web and updates one report with its sources. |
| **Watch a price** | Checks products or pages, keeps the price history and marks price drops in its report. |

## The gallery

**Workflows → Gallery** lists the ready-made starting points. Every card names the building
blocks its setup creates, for example *Automation, Prompt template, Specialist, Skill*, and says
how many of your automations were set up from it. **Something else** at the bottom links to a
new automation and a new prompt template: a workflow is nothing more than those blocks, put
together for you.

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

## Reading the page

**Yours** lists each workflow with its state, its schedule and its **latest result**: the
agent's own one-line summary, with **Open report** when it published one and **Open session** for
the run itself. **Run now** starts a run without waiting for the schedule.

| State | Means |
|---|---|
| On | Runs on its schedule. |
| Paused | You paused it, or it paused itself after several failures in a row. |
| Failing | The last runs failed. The result line says why. |
| Changed elsewhere | Its schedule or instructions were edited in **Workflows → Automations**. |
| Needs your confirmation | An edit made elsewhere lets a run do more than you agreed to. New runs wait until you confirm. |
| Setup not finished | Setup was interrupted. Open it and choose **Continue setup**. |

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

Tokens per run are not limited. The limits of a workflow are those of its
[automation](/guide/automations), where you can change them.

## Change, pause, remove

Open a workflow to change it.

- **Change** its answers. BattleLab shows what it will do after the change; **Save change**
  applies exactly that. The form shows what the automation holds now, so a value or a schedule
  you changed in the automation's editor is what you see here. If you changed the automation in
  a way this form can't show (another prompt template, a schedule with several days), the form
  is replaced by a link to the automation: change it there.
- **Pause** stops new runs until you **Resume**.
- **Remove workflow** deletes its automation, so no new run starts. Its prompt template, project,
  folder, files, sessions and reports are **kept**. A run in progress is not stopped: open its
  session to stop it.

## If setup is interrupted

If BattleLab restarts during setup, the workflow shows **Setup not finished** with what already
exists. **Continue setup** picks up where it stopped and creates nothing twice.

If the restart happened while the first run was starting, BattleLab may not know whether it
started. It says so and does **not** start it a second time by itself. Check the workflow's runs,
then choose **Run now** if you want one.

## The Workflows section

**Workflows** is a section of its own in the top bar. Its menu has two entries:

- **Workflows**: this page, the workflows you added.
- **Automations**: what a workflow is made of. **Webhooks** is a tab of that page, and the list
  of [actions](/guide/actions) is linked from the automation wizard.

What a workflow's run published is under **Library → Reports**, with everything your sessions
published. A report can be any file or a whole static site; agents and the API call it an
*artifact*. **From workflows** and **From sessions** filter the list by where a report came from,
and a report a workflow's run made names that workflow and links to it.

No address changed when Automations moved out of Library, so bookmarks and the links in
notifications still open the same pages.

## How it relates to automations

A workflow is a project (or a folder you chose), a [prompt template](/guide/templates) and one
[automation](/guide/automations) that starts a session with that template. You can open the
automation and edit it like any other; the workflow then shows **Changed elsewhere** and names
the part. The automation's page says **Made from** the workflow gallery item it came from. Workflows exist so that you don't have to
build the automation yourself.
