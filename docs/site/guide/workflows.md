# Workflows

A **workflow** is a job BattleLab does for you on a schedule: an agent starts, does the work in
its own folder, and you read the result. You pick one, answer a few questions and confirm once.
There is nothing else to set up first.

Two workflows ship with BattleLab:

| Workflow | What it does |
|---|---|
| **Keep a report up to date** | Researches a topic on the web and updates one report with its sources. |
| **Watch a price** | Checks products or pages, keeps the price history and marks price drops in its report. |

## Set one up

On a fresh install, [first-run setup](/start/first-login#first-run-setup) ends with this same
form: its last step lists the workflows and sets one up. Afterwards:

1. Open **Library → Workflows → Add a workflow** and pick one.
2. Answer its questions: what it is about, and how often it should run (every hour, every day or
   every week, at a time you choose).
3. Read **What it will do**. These lines come from BattleLab, not from the workflow: the folder it
   creates, the agent it starts, the schedule and the limits.
4. Choose **Set up and run now**.

BattleLab creates a project with its own folder, the schedule, and starts a first run so you see
a result straight away. Clicking twice sets up one workflow, not two.

Under **Advanced** you can choose the agent (when more than one can run unattended) and switch the
first run off.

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

## Tool permissions

A workflow's session **asks before it uses a tool**, like a session you start yourself. An
unattended run that asks waits for your answer: it shows up under the workflow with **Open
session**. A question nobody answers within ten minutes is refused for you, and the agent
carries on without that tool, so a run never waits forever. Start with **Run now** while you are
there: you see which tools it asks for and can answer them.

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
| Changed elsewhere | Its schedule or instructions were edited in **Library → Automations**. |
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
  applies exactly that.
- **Pause** stops new runs until you **Resume**.
- **Remove workflow** deletes its schedule and instructions, so no new run starts. Its project,
  folder, files, sessions and reports are **kept**. A run in progress is not stopped: open its
  session to stop it.

## If setup is interrupted

If BattleLab restarts during setup, the workflow shows **Setup not finished** with what already
exists. **Continue setup** picks up where it stopped and creates nothing twice.

If the restart happened while the first run was starting, BattleLab may not know whether it
started. It says so and does **not** start it a second time by itself. Check the workflow's runs,
then choose **Run now** if you want one.

## How it relates to automations

A workflow is a project (or a folder you chose) plus one [automation](/guide/automations) that starts a session with the
workflow's instructions. You can open that automation and edit it like any other; the workflow
then shows **Changed elsewhere** and names the part. Workflows exist so that you don't have to
build the automation yourself.
