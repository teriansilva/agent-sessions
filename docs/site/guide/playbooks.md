# Playbooks

A playbook packages a workflow, its evidence checks and optional project materials. Open
**Library → Playbooks** to browse your installed bundles. Tap anywhere on a card to open it.
Bundled examples are read-only; **Duplicate to local** creates an editable copy with fresh
identifiers and remapped references.

A playbook's page has one bar: **Edit playbook** (or **Duplicate to local** on a bundled one),
**Export**, **Import…**, and a **⋯** menu with **Duplicate**, **Set as default** / **Clear
default** and **Delete playbook…**. Its facts (version, source, requirements, variables and what it
ships) sit beside the flow. Each card you own has its own **Export**, and **Import from file**
closes the grid next to **New playbook**; see [Sharing](/guide/sharing).

## Start from an example

**Forgejo workflow** describes planning an issue, implementing on a branch, independent review,
merge, deployment and live verification. The review is a role of its own: a Senior specialist with
the `code-review` skill, never the one who implemented. A changes-requested review returns to
implementation for up to four rounds. Choose the reviewer account the review posts as, such as an
existing Hermes bot, and describe the CI/webhook trigger you already operate. The template installs neither the reviewer nor its
trigger. A separate operator check before merge confirms that the requested reviewer approved
the exact head and every required check is present. To have every issue and pull request reviewed
automatically, have a [webhook](/guide/webhooks) start an API session that reviews each one.

**Research brief** describes agreeing on a question, drafting with citations and uncertainty,
independent review with up to three revisions, and explicit operator acceptance. It has no
connections or publishing action.

To customize either example:

1. Open its card and choose **Duplicate to local** in the bar.
2. Open **Edit playbook**, rename your copy and select a step.
3. Choose who performs it: an agent **role** (the skills it needs and a minimum grade), an external service, or the operator. Then edit its instructions and completion rules.
4. Set dependencies and a bounded rework target. The target must be an earlier dependency, and the
   condition names an evidence check on the reviewing step. The round limit is 1–10.
5. Save. A validation error names the field to correct. A conflicting save preserves your draft
   for comparison or for saving as another new playbook.

The examples name roles, not agents: a step never says which agent or model runs it. When a
mission runs, a specialist from your pool fills each role. A skill a role needs but your skills
library lacks is flagged in the editor. Target examples are hints; they do not
silently select a repository or endpoint. Credentials belong in secret bindings, never in a
brief, README or ordinary variable default.

## What runs today

You can browse, duplicate, edit and save these templates. **Saving does not execute the flow.**
Automatic mission step dispatch and review/fix transitions are still being implemented. The
steps describe the intended process; they do not grant permission to merge, deploy, publish or
send messages. Project-file deployment and flow execution are separate operations.

A playbook's files and inputs reach a project on the project's **Playbook** tab in
[HQ → Projects](/guide/projects): review, then apply. The tab also verifies, updates, changes and
removes a deployed playbook. New project no longer has a playbook step; create the project first,
then open its Playbook tab (the page after the create links there).

An external actor names work performed by a service you operate; its label does not connect or
invoke that service. The existing review probe checks authorized reviews at the current head,
but does not filter by the requested reviewer username. Keep the Forgejo template's manual
reviewer confirmation and deployment approval when adapting it.

## Create your own

Choose **New playbook**, name it and build its workflow on the canvas. The parts are on the left:

- **What starts it**: a time, a schedule, a webhook, or you. See [What starts it](#what-starts-it).
- **Steps**: an agent, you, someone else, or a note.
- **Specialists**: the ones in your library. A playbook stores the skills the step needs, not the
  specialist, so any specialist with those skills can do it. A specialist that can't be used says why.

Drag a part onto the canvas, or choose its **+** to add it after the selected step. Pull an arrow from a
step into empty space to choose what comes next, or onto another step to connect the two. Everything
stays a draft until **Save playbook**, and **Undo** takes back one action at a time.

Hold Shift to select several steps, with clicks or by drawing a box. Then you can move, copy, duplicate or
remove them together. A copy keeps the arrows between its steps. If a link pointed to a step that is
no longer there, the page names it.

| Key | What it does |
|---|---|
| Arrow keys | Move the selected step |
| Ctrl+Z, Ctrl+Shift+Z | Undo, redo |
| Ctrl+C, Ctrl+V | Copy, paste |
| Ctrl+D | Duplicate |
| Delete | Remove |

On a Mac, use Cmd instead of Ctrl.

Steps stay where you put them. Moving a step doesn't
change the playbook. **Auto-layout** arranges them again. **List** shows the same steps as rows with the
same actions. On a phone, **Add step** opens the parts.

### What starts it

A start is an [automation](/guide/automations) that runs this workflow in one of your projects. The canvas
shows every start of the workflow left of its steps: when it starts, in which project, and whether it is
on. Add one from **What starts it** and set it up in the panel beside the canvas. The project needs this
playbook, in its current version.

- **Save playbook** first shows what changes: steps, starts, and what each start may do. Nothing is
  saved until you confirm. If only steps change and no start is on, it saves at once.
- **A new start is off.** Open it and choose **Enable…** to approve what it may do.
- **A start that is on and would be allowed more** asks you: allow it, or save it switched off.
- **When you change the steps**, starts in a project with the old steps start nothing until you update
  that project and approve them again. The page names them and links to the project.
- **A start that isn't finished** stays on the canvas and is not saved. The page says what is missing.
- **If no answer comes back**, choose **Finish the save**. It never does anything twice.
- Your changes are kept while you make a webhook or add the playbook to a project from here. They are
  lost if you close or reload the page.

### Let HQ draft or change it

Ask HQ for a playbook, or for a change to one you saved. Its card shows every file and has two ways on:

- **Show on the canvas** puts HQ's version into the picture as one change. Each step says **New, by HQ**
  or **Changed by HQ**, and a bar lists everything that is different, also what was removed.
  - **Undo all** takes it back. **Keep** only removes the marks. Change it further if you like.
  - Nothing is saved until you choose **Save playbook**.
  - If you changed the playbook since HQ read it, the page asks first. **Use HQ's version** replaces
    yours on the canvas, and Undo brings yours back.
- **Save as it is** saves HQ's version without opening it.

After a save, the card says what your Library holds now.

**HQ sees the canvas you have open.** While a playbook is open, a message to HQ carries it, with what
you haven't saved: steps, details, files and starts. So you can say "check the docs before the review"
and HQ works from exactly what you see. The line at the top of HQ says so, and your message notes it.

- **Leave it out** keeps the canvas out of your messages until you choose **Let HQ see it** or open the
  editor again. A canvas over 512 KiB stays out by itself, and the line says that.
- Values of your stored secrets are taken out before HQ sees it. HQ can read such a canvas but not change it.
- If you didn't change anything since your message, HQ's version goes straight onto the canvas.

**HQ can also set up what starts it**: "run this every weekday at seven". It adds, changes or removes
starts as part of the same change.

- A change with starts, or one made from unsaved work, has no **Save as it is**. You look at it on the
  canvas and save it there.
- A new start is off until you turn it on. What HQ can't know, such as which webhook, says **Not
  finished** until you fill it in.
- If HQ read other people's text first, such as an issue or a tool's description, the card and the bar
  say so.

**Playbook details** holds the name, summary and README. **Workflow properties** names the workflow and
defines its inputs. Select a step to open its **Properties**:

- **Who performs this step**: an agent **role** (required skills from your skills library, by
  exact id, and a minimum grade: Intern, Specialist or Senior), an external service, or the
  operator. A playbook saved in an older format (4 or earlier) shows its recorded agent and model
  read-only; **Upgrade this playbook to format 5…** converts it, listing every agent step and
  asking which of its skill references become that step's role. After an upgrade, **Revert to
  format 4…** restores the previous file exactly; a playbook created in format 5 has nothing to
  revert to.
- **Instructions** describes the work, with manual prompts or retained copies from the template library.
- **Completion rules** defines the independent evidence required for completion.
- **What happens next** sets prerequisites and bounded review loops. **Starts after**, Move up/down
  and Remove all work without dragging; Move up/down changes a step's number, not its prerequisites.

Use Tab and Enter/Space to select a graph node. **Back to flowchart** or Escape returns to the
workflow and restores node focus, including on phones. Clicking the background shows workflow
properties. Advanced groups hold technical IDs, outputs and independence constraints.

Saving writes a local bundle; it does not modify projects pinned to an earlier revision or run
a workflow.

## Add prompts directly to a step

Select a step in the flowchart and open **Instructions**. Keep the brief in **Step instructions**,
then use **Add manual prompt** or **Import template**. Prompts follow the brief in the order shown;
the up/down buttons change their order without dragging. Removing a prompt leaves its library
template and completion rules intact.

Template import previews the source and asks you to map every field to a declared non-secret
playbook input. The copy is unsaved until **Save playbook**. Importing the same template twice
creates independent copies. Secrets and image attachments cannot be imported into text prompts.

**Compare source** shows your customized copy beside the current source. Cancel keeps your copy;
**Adopt source update** explicitly replaces its instructions and retained source in the draft.
If fields changed, choose and map the source again. A deleted source leaves the retained copy
usable. A stale import refuses without discarding your choices. Nothing is sent during these edits.

## Pass values from step to step

An agent step can pass typed values to later steps: a severity, a summary, a link, an artifact. The
later step's agent gets exactly those values when it starts.

In the editor:

1. Open the step and choose **Add a value** under **Hands over**. Give it a name and say what it is.
2. Pull an arrow from the value to a later step. Or open that step and choose **Choose a value** under
   **Gets**, which also works on a phone.

The step then also runs after the one that hands the value over. If you remove that order, the value or
its step, the editor says which steps no longer get it, and **Undo** brings it back. Passing values saves
the playbook in format 6, which an older BattleLab can't open.

In the flow file it looks like this:

```toml
[[steps]]
id = "triage"
title = "Triage"
actor = { kind = "agent" }

[[steps.gives]]
name = "severity"
type = "choice"
choices = ["low", "high"]
about = "How bad it is"

[[steps.gives]]
name = "summary"
about = "What is broken, in two sentences"

[[steps]]
id = "fix"
title = "Fix it"
actor = { kind = "agent" }
after = ["triage"]

[[steps.takes]]
from = "triage.severity"

[[steps.takes]]
from = "triage.summary"
```

- **Types**: `text` (at most 8 KB, the default), `number`, `yes_no`, `choice`, `link`, `artifact`,
  `branch` and `commit`. Add `optional = true` to a value the step may leave out.
- **The step is done only when its values are there.** BattleLab adds that check itself. An agent that
  stops without them is asked to continue.
- **Every later step can get them**, not only the next one. If two values share a name, give one another
  with `as = "…"`. A step can also get the facts it lists under `outputs` (pull request, branch, commit),
  which BattleLab reads itself.
- **A value only informs the next agent.** It can't choose what a check looks at, a folder, an agent or a
  recipient.
- **Secrets are refused.** A value that holds one of your stored secrets, or looks like a password or
  token, isn't accepted, and the agent is told why without the value being repeated.
- **After a rework round** the old values no longer count. The step passes new ones.

The agent passes values with a BattleLab tool (`hand_over`), so its specialist needs a client that can
load BattleLab's tools, and a scope that includes `battlelab_shelf`. Claude asks before it uses the tool,
unless your [permission setting](/guide/missions#permission-bypass) skips its prompts. HQ knows these fields and can write such a flow for you.

### Bundle compatibility

Format 4 can retain an ordered `prompts` array directly on a step. Each prompt has an ID, a title
and its instruction body. Imported templates also retain their original definition, content
revision and explicit mappings to the bundle's inputs. Editing or deleting a library template
does not change a retained copy; comparison returns a separate candidate for explicit adoption.

Both the manifest and flow must declare format 4. Existing bundles are never upgraded on read;
older builds refuse this version. The existing `step.checklist` field continues to mean completion
evidence, independently of prompt text. Copying a bundle preserves those rules and gives retained
prompts fresh IDs.

The authoring API returns unsaved copies and comparisons. Its text prompts cannot interpolate
secrets or import image attachments. Inputs are portable names, never stored library values.
The composed instruction keeps the brief followed by prompts in saved order and refuses missing
inputs or an oversized result. These services do not launch work; workflow execution remains a
separate integration.
