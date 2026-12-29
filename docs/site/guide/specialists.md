# Specialists

A **specialist** is a job you can hand work to: a title (*Intern*, *Implementer*, *Reviewer*,
*Bookkeeper*), what it does, the skills it brings, the agent and model it runs on, and how many can
work at once. Specialists live in **Library → Specialists**, the pool your missions will be staffed
from. A specialist runs *on* one of your agents; it doesn't replace it.

The pool starts empty. BattleLab creates nothing for you.

## Create one

1. Open **Library → Specialists** and choose **New specialist**.
2. Start from a template (Intern, Implementer, Reviewer, Bookkeeper or
   [Researcher](/guide/web-research)) or from scratch. A template fills in the job: the title,
   a summary and suggested skills. The agent and the model are always yours to pick.
3. Choose the **agent** and **model**. For an API client you can also pick an effort level.
4. Add **skills** from your skills library, set the **capacity** (1 to 8 at once), and save.

Only agents that can load BattleLab's tools can carry skills. The agent list marks the others with
"cannot load skills", and the editor won't save a specialist with skills on one of them.

## Scope: keep a specialist to its area

Under **Scope** in the editor you decide what a specialist's sessions get. Two switches, each off
by default (off means not limited):

- **Limit MCP servers**: tick the servers it may use, from your Library and BattleLab's own tools
  (`battlelab_hq` to report to HQ, `battlelab_memory`, `battlelab_shelf` for mission deliveries,
  `battlelab_artifacts`, `battlelab_secrets`). Everything not ticked is off, including servers the
  agent has configured itself. Its own skills always load. Ticking a server never enables it for a
  project: it still needs to be enabled and checked there. With nothing ticked, the specialist gets
  no MCP server at all.
- **Limit built-in tools**: the agent's own tools, in five groups: **Shell**, **Read files**,
  **Write files**, **Web** and **Subagents**. Choose **Allow only the ticked** or **Block the
  ticked**. A built-in tool BattleLab can't place in a group yet is off whenever this switch is on.

The scope is part of the version: saving a change makes a new version, and sessions started from an
older version keep its scope. It's enforced every time a session of the specialist starts: a new
session, a reopened one, an unattended start from HQ, a mission step and a webhook session. A
running API session shows it at the top of **Properties → Tools**.

The scope picks servers and built-in tools. It doesn't change what an allowed MCP server can do,
and it isn't a sandbox: with **Shell** allowed, a session can reach what the other groups can.

Only some agents can enforce a scope (today Claude Code, in the terminal and as an API client). On
any other agent the editor won't save a scope, and a start is refused with
`scope_unenforceable` rather than running without it. A scoped specialist can't be exported or
shared with a peer yet: the copy would run without its scope.

Example: "only the forgejo server and HQ reports, no shell, files, web or subagents": tick
**Limit MCP servers** with `forgejo` and `battlelab_hq`, then **Limit built-in tools** with **Allow
only the ticked** and nothing ticked.

## The pool

Each card shows the specialist's job, the agent and model it runs on with its grade, how many run
against its capacity, and its skills; a **Scoped** chip marks one with a scope. Tap anywhere on a
card to open it. Filter the pool by grade,
or choose **Archived** to see the archived ones. **Export** on a card shares that specialist (and
the skills it pins); **Import from file** closes the grid. See [Sharing](/guide/sharing).

A specialist's page has three tabs under the same bar as every Library item (**Export**,
**Import…**, and a **⋯** menu with **Archive** / **Unarchive**): **Edit** (the editor),
**Versions** and **Used by**.

## Ask HQ for one

HQ can propose specialists too: "set up a specialist that writes our release notes", "give the
Code Reviewer the stronger model", "archive the QA Runner". Each one is a card in the
conversation, and nothing is created or changed until you tap it.

- A **new specialist** card shows the whole specialist: summary, agent, model, effort, grade,
  skills with the revision each is pinned at, and capacity. **Create specialist** creates it.
- An **edit** card shows what changes, field by field (− before, + after), and saves a new
  version. Missions that pinned the old version keep it.
- **Archive** and **Unarchive** change no version. Archiving deletes nothing.
- The grade is never chosen on a card. It follows the model, from your model grades.
- When HQ proposes several at once, each card folds to one row. Open a row to read the whole
  specialist; only then can you create it.
- If something changed before you tapped (someone edited the specialist, a skill changed, the
  agent no longer offers the model), the card reads **Out of date** with the reason and nothing
  is saved. **Ask HQ again** asks for a new card. **Refused** means the Library said no and
  nothing changed.

HQ picks the agent, model and skills only from your own lists, and the same rules apply as on
this page: capacity 1 to 8, skills only on an agent that can load them.

## Versions

Saving an existing specialist makes a new version. Older versions never change, so anything that
was approved with version 3 keeps version 3. Archiving a specialist hides it from new use; its
versions stay readable.

**Versions** lists every saved version, newest first: when it was saved, the agent, model and
effort it runs on, what changed from the version before, and how many missions, automations and
sessions use it. Choose a version to see it beside another one (the current one unless you pick
**Compare with**). Every field is shown, and the ones that differ are marked.

**Used by** shows what pins which version of the specialist, in three groups:

- **Missions**: each step whose team names the specialist, with the mission's state, its plan
  revision and whether that revision is approved. **Update to v*N*** assigns the current version
  on the step, the way the mission's Team panel does. That makes a new plan revision, so you
  approve the plan again on the mission. It also clears a model override you set for that step
  in that mission (the row says so first). A mission that has started can't change its team; the
  row says why. A step's alternates are listed too; change those on the mission.
- **Automations**: each automation that starts a session as the specialist, or whose playbook run
  names it for a step. **Update to v*N*** saves the automation with the current version. If it is
  enabled, you're asked to approve its new scope first, in the automation's own approval dialog.
  Cancel, and nothing is saved. A disabled one asks when you enable it.
- **Sessions**: sessions running as the specialist now. A session keeps its version until it
  ends, so it is never updated.

**Update all** updates every mission and automation that can take it, one at a time. Each enabled
automation still asks for its own approval. If a group can't be read right now, it says so
instead of looking unused.

A skill is saved at the version your library has right now. If you edit that skill later, the card
says **changed in your library**. Open the specialist and save it to pick up the new version.

## Grades

Every specialist shows a grade: **Intern** (fast and cheap), **Specialist** (strong) or **Senior**
(frontier). You never type it: it comes from the specialist's **model**, through your own map in
**Settings → Agents → *the agent* → Model grades**.

That map starts empty, because BattleLab can't know how you rate a model. Until you grade a model,
specialists on it show **Ungraded**. A procedure step that asks for a minimum grade can't use an
ungraded specialist; a step that asks for any grade can. "Agent default" is never graded, because
it isn't one model.

Changing a grade re-grades every specialist on that model at once.

## Specialist notes

A specialist keeps its own notes **for each project**: what it learned working there, separate from
the project's shared notes. They live in the project's memory, follow the project's memory switch,
and never travel to another project. Open **Library → Memory**, pick the project, and its
specialist notebooks are listed beside its own notes.

## Capacity

Each specialist has a capacity: how many of its sessions may run at once. The whole pool has a
limit too, set on **Library → Specialists** (6 by default). Lowering either never stops what is
already running: the card shows **over capacity**, and new sessions wait until some end.

**Reserved for automations**, beside the pool limit (at least 1, default 1), keeps that many pool
slots for automation steps: other starts can use the rest, an automation step any free slot. When
an automation step finds its specialist or the pool full, it waits in the
[automation queue](automations.md#the-automation-queue) and starts when a slot frees, instead of
failing.

## Start a session from one

On **New session**, pick a specialist under **Start from a specialist**. Its agent, model and
effort are chosen for you, and a note says what comes with it: its skills, read-only, and its notes
for this project. A specialist that is at capacity, whose agent can't start here, or that runs on a
chat agent is listed but can't be picked. Your choice is kept if you go off to create a project
first, as long as the specialist hasn't changed in the meantime.

To give a session skills without a specialist, see [Skills](/guide/skills).

Change the agent or the model afterwards and the session starts as a plain one, without the
specialist.

The session takes one of the specialist's slots while it runs, and gives it back when it ends.
Reopening the session later takes a slot again, on the same version and the same model: if the
specialist is full by then, or you've archived it, it won't reopen until a slot is free (or you
unarchive it). If you changed one of its skills in your library since that version was saved, the
start is refused until you save the specialist again.
