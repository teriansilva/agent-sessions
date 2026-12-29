# Projects

Sessions accumulate. A month in, the sidebar is a hundred rows across a dozen unrelated codebases,
and "which of these was the API refactor" stops being answerable. Projects are the fix.

## Project administration: HQ → Projects

Every project's setup is on one page: **HQ → Projects** (`/projects`), from the HQ menu in the top bar
(on a phone, from the section button's **Go to** sheet). It replaces Settings → Projects; an old `/settings/projects` link opens
it.

- **Projects** lists every project as one row: its colour and name (a star marks the default
  project), its folders, what new sessions start as, its playbook (with **Update → v*N*** when a newer
  revision waits) and whether its memory is on. A row opens the project's page. Archived projects sit
  under **Archived**, with **Unarchive**. **New project** opens the wizard.
  You can open a project and edit its settings while BattleLab counts its sessions. An ellipsis in
  the Sessions column means the count is pending. A dash means it is unavailable. Use **Retry**
  to request the count again. **Archive project** becomes available once you can see how many
  sessions it affects.
- **Folders & discovery** holds the project roots, the folder exclusions and the overview
  visibility (the [table below](#visibility-three-settings-that-are-easy-to-confuse) says what each
  does). A folder a project has adopted is managed on that project's page; an unassigned folder can be
  switched off or renamed here.

A project's own page (`/projects/<id>`) has four tabs:

- **General**: name, colour, default project, default folder, the project's folders (add or
  release one), [what HQ sends here](#what-hq-sends-here), and archive or delete.
- **Session defaults**: what new sessions in the project start with (see
  [Session defaults](#session-defaults)) and its artifacts default, saved together. If one of the two
  saves fails, the other stays saved, and the page says which one didn't save.
- **Playbook**: the project's [playbook](/guide/playbooks). With none, the library: choose one, set
  its inputs, **Review playbook changes** to see every file and binding it would write, then **Apply
  reviewed changes to this project**. Nothing is written before Apply. With one applied, the tab shows
  what is deployed and **verifies it when you open the tab** (and again on **Verify again**): each
  check is green, amber when it needs you (an input with no value), red when it found a real failure
  (a missing binary, a file that drifted). **Review update** appears when the playbook has a newer
  revision; **Change playbook…** removes the current one through its reviewed removal, then offers the
  library; **Remove playbook…** shows the removal plan first. If a bind, apply or removal is
  interrupted, the tab shows what each file reached and **Resume** finishes that same operation,
  from any page or browser, and never starts a second one. A resumed bind stops before anything is
  written; **Apply reviewed changes to this project** is then its own step. An archived project can't take a playbook: verify and
  remove still work. A refusal from the server is shown in its own words.
- **Memory & equipment**: the project's memory switch (the same switch as Library → Memory), the
  secrets bound to the project, its [MCP servers](mcp-servers.md) and the automations that target
  it. Secrets, MCP servers and automations are listed read-only, with links to where you edit them.
  An MCP server row shows where its credentials come from (**Shared** or **Own**) and whether a
  new session here gets its tools: **Passed**, or what it still needs (credentials, a check, a new
  check after a change). A disabled server is listed and says so.

A list that cannot be read says so where it would be, with **Retry**; it is never shown as empty.

## Projects are entities, not folder names

A project is a real record — `{id, name, color, folders, archived, session_count}` — managed
through `GET/POST/PATCH/DELETE /api/projects`. It owns a *set* of folders, so one project can span
several checkouts, which is what actually happens with worktrees and per-issue clones.

Assignment is a sidecar write: `PATCH /api/sessions/{sid}/metadata` with `{project_id}`, or `null`
to clear it. As always, nothing is written to the engine's own store.

Each project carries a colour, and sessions can override it individually, so a glance at the
sidebar tells you which world a row belongs to.

## AI auto-sort

Assigning every session by hand is exactly the chore that stops people from using a system like
this. Auto-sort does it: a background pass reads unassigned sessions and proposes a project for
each, using the same OpenAI-compatible endpoint configuration as [AI review](/guide/ai-review).

It is deliberately conservative:

- A **confidence floor** (`confidence_min`) — a proposal below it is discarded rather than guessed.
- A **cap per pass** (`max_per_pass`) so a bad configuration cannot relabel your whole sidebar in
  one sweep.
- **Call spacing** of 1 second between model calls, so a local model is not stampeded.
- Near-misses are retained (up to 8) for inspection rather than silently dropped.

Auto-sort only ever touches sessions with **no** project. It does not second-guess an assignment
you made.

## Session clusters

With many sessions in one project the list stays flat: five sessions fixing one bug and five on
a release look alike. HQ groups a project's sessions by **topic** and names each group.

- The **Projects & clusters** field in the sidebar's **Filters** block is the project filter.
  Each pick is a chip with its own ×. With no chips it reads *All projects*. Press the field, or
  start typing, to open the project tree under it. The tree lists each project with its
  clusters, its missions and *Not clustered*. Press one to add it, or type to narrow the tree.
  Esc closes it. The folded **Filters** header names what you picked. Each session row shows
  its cluster. With clusters off, the tree lists the projects and their missions.
- Clusters follow the work. A new session joins a cluster, a new topic becomes a cluster once two
  sessions work on it, and a cluster that runs out of sessions goes away.
- **Rename** a cluster and the title is yours: HQ keeps moving sessions in and out but no longer
  renames it. **Keep title** does the same for the title HQ chose. **Let HQ rename** hands it
  back.
- **Move to cluster…** in a session's ⋯ menu puts the session where you want it, and it stays
  there. Choose **Back to HQ's choice** to let HQ decide again. You can also name a new cluster
  there.
- A cluster's ⋯ menu merges it into another, asks HQ to look at the project again, or dissolves
  it. Dissolving frees its sessions; HQ may group them again later.
- A session a mission holds is shown under its mission, not in a cluster. A cluster never spans
  projects.

HQ reads the session titles and AI summaries the [session review](/guide/ai-review) wrote, so a
session appears in a cluster after its first review. Sessions you excluded from AI review are
never sent. The switches are in [Settings](/guide/settings#session-clusters-ai-clusters).

## Visibility: three settings that are easy to confuse

These do genuinely different things, and the difference matters:

| Setting | Effect |
|---|---|
| **`projects_hidden`** | A *launch-location* control. The folder drops out of the new-session picker; its **sessions stay in the sidebar**. |
| **`folder_exclusions`** | Blocks the folder outright — its sessions are not listed, and resume is blocked. |
| **`projects_mode`** | `all` (default) or `included` — the only genuinely default-deny mode: with `included`, only explicitly listed projects appear. |

The first one surprises people, so it is worth restating: hiding a project hides where you *start*
work, not the work itself. If you want a folder gone from the listing entirely, that is
`folder_exclusions`.

## Creating a project

**New project** is one screen at `/projects/new`, followed by a choice of workflows. It is on the
dashboard, under the project picker in **New session** ("+ New project…"), and on
**HQ → Projects**. The session list is hidden while it is open.

**The one screen** asks two things:

- **Project name**: any name. If an active project already has it, you are warned and can keep
  it.
- **Folder**: a **new folder** (a parent, `~` by default, and a folder name, which is suggested
  from the project name), an **existing folder** you browse to, or **Clone a repository** (see
  [Cloning a repository](#cloning-a-repository) below). A new-folder name that is already there is
  labelled *existing folder, reused*: the project uses it as it is, and no file in it is changed.
  A folder that overlaps one another project owns is flagged, because a folder belongs to one
  project.

Everything else has a default and sits under **More options**:

- **Colour**: one of the sixteen colours Settings → Interface → Accent offers, or none. The first
  colour no other project uses is preselected. A project's General tab uses the same picker; a
  project whose colour is not one of the sixteen (an older palette, or a hex set through the API)
  keeps it, shown first as *Current colour*.
- **New sessions start with**: the agent, its model and reasoning effort, and whether permission
  prompts are skipped, for new sessions in this project. Each can stay on **Global default**
  (Settings → Agents). A model and effort belong to the project's own agent, so they are offered
  once you pick one. Leaving everything on the global defaults stores nothing.
- **Make this my default project for new sessions.**

All three can be changed later on the project's page.

Nothing is written until you press **Create project**. Then the new folder is made (only if it is
absent, and only under your home directory), the project is created, and the default is set if you
asked for it. If the server refuses (for example, the folder already belongs to another project),
you stay on the same screen with its reason, and what you entered is still there to change. A
folder that was made before the refusal is left where it is and named. A known refusal can be
retried. If the creation response is lost or the server cannot establish its outcome, the page
prevents another create: check **HQ → Projects** first.

**Then: add a workflow.** The project exists now, and the page lists the
[workflows](/guide/workflows) that fit its folder. Pick one, answer its questions, read what it will
do, and confirm: it runs in the project's folder, and no second project is made. This step is
optional. **Open the project**, **Start a session**, **Plan a mission here** and **Show on the map**
are right below the list.

- If no workflow fits the folder, the page says so.
- If workflows cannot use the folder at all (it is outside your project folders, or excluded),
  the page says that instead, with the link that fixes it.
- If something else is missing (no agent that can start unattended), the workflow you pick names
  it and where to set it up.
- If the list cannot be read, the page says so and offers **Retry**.

In every one of these cases the project is created and stays.

**Playbooks.** A playbook is no longer chosen while the project is created. Apply one on the
project's **Playbook** tab, which reviews what it would change before anything is written (see
[Playbooks](/guide/playbooks)). The step after the create links there.

### Cloning a repository

**Clone a repository** copies a git repository into a new folder and makes the project on it. Enter the repository's address, pick how to sign in, and choose the parent folder
and folder name (the name is suggested from the address).

- **The parent must be inside a project root.** A clone writes a whole repository to disk, so it
  only works under a folder you named as a project root in **HQ → Projects → Folders**. With no
  root set, the card is off and says so.
- **Sign-in.**
  - *None* is for a public repository.
  - *Access token* is for a private repository at an `https://` address. Type the token for this
    one clone, or pick a **saved secret**: a global secret variable from **Library → Prompt Templates → Variables**,
    chosen by name. A typed token is used once and then forgotten. Either way the token is handed
    to git for that one clone only; it is never written into the folder, the address, the
    repository's settings or a log. The username is optional: leave it empty for a host that takes
    a token alone.
  - *SSH key of this machine* is for an `ssh` address (`git@host:team/repo.git`). It uses the SSH
    keys of the machine BattleLab runs on, as `git` in a terminal there would. If that machine has
    never connected to the host, the clone stops and says so: connect once from a terminal session
    and check the fingerprint, then create again.
- Do not put a user name, password or token in the address. The page and the server both refuse
  one.
- **Nothing is written before Create.** The clone runs when you press **Clone and create
  project**, and the page shows it running. A large repository can take a few minutes; keep the
  page open. When the clone has finished, the project is created on the cloned folder.
- **If the clone is refused** (the sign-in, an unknown SSH host, a folder that already has files,
  two clones already running), nothing is created and the page says why; the sign-in and the
  folder are on the same screen to change.
- **If BattleLab restarts while a clone runs**, its outcome is not known. The page creates
  nothing more and offers two ways on: use the folder as an existing folder after you have looked
  at it, or change the folder name and create again. It never clones into that folder a second
  time and never deletes it.

**A playbook in the repository.** After the project is created, BattleLab looks for playbooks
committed in the repository: a folder that holds a `playbook.toml` and is named after the
playbook's id. The recommended place is `.battlelab/playbooks/<id>/`. It reads the committed
files only, never anything a checkout could change.

- One playbook found: it is added to your Library and the page offers **Review this playbook**,
  which opens the project's playbook screen with it chosen.
- Several found: none is added until you pick one.
- A playbook whose id your Library already has with different content is shown, and nothing is
  imported or replaced. An invalid one is shown with the reason.
- If the search fails or takes too long, the project is still complete; **Look again** repeats
  only the search.

Finding a playbook never applies it. It becomes the project's playbook only after you review what
it would change in the folder and apply it, like any other playbook.

Later `git pull` and `git push` in the cloned folder use the machine's own git setup. A token
typed or picked on the page is not kept for them.

After the create you can add a workflow, open the project, start a session in it, plan a mission
in it, see it on the map, or go back to where you started. From New session, you return with the new project and its
folder selected, and your agent and permission choices kept. **Cancel** puts New session back
exactly as you left it. If you have typed anything, leaving asks first.

## The legacy folder-creation endpoint

`POST /api/folders/mkdir` creates a folder only inside a base directory you have allowed via
`AGENT_SESSIONS_PROJECT_ROOTS` (an `os.pathsep`-separated list). If it is empty or unset the
endpoint is **off** entirely, not merely hidden in the UI. When it is set, the target path is
`realpath`-resolved and must land strictly under a listed root, so neither a symlink nor a `..` can
escape it. The app itself no longer calls it: the New project wizard and the folder picker use
`POST /api/fs/mkdir`, which is bounded to your home directory the same way.

::: info Verified against
Commit `218cf3a` — `docs/reference.md § Sessions & projects`; `src/agent_sessions/projects.py`; `src/agent_sessions/fsbrowse.py § make_dir`; `web/src/routes/NewProject.tsx` (#1187); `src/agent_sessions/autosort.py § NEAR_MISS_CAP, CALL_SPACING_S`; `src/agent_sessions/prefs.py § PROJECT_MODES`.
:::

## Where a new session starts

A session starts in its project's default folder. **New session** has no folder control of its
own: each project row shows its folder, and the line beside **Start session** names the folder the
session will start in. A project with no default folder falls back to your global default folder,
and that line says so. With neither, Start stays disabled and the line links to the project's page
in **HQ → Projects**, where you set its folder.

## What HQ sends here

When you send HQ something without naming a project ("file these", a photo of a meter, a bank
export), HQ decides where it goes. It reads one thing per project: **What HQ sends here**, on the
project's **General** tab. Write it as you would tell a person, up to 500 characters: "Receipts,
bank exports, meter photos and letters for the rental house."

- **One clear fit**: HQ passes the work on with its files. It continues idle work it already
  drives in that project, or starts something new there. Your Authority setting decides whether that
  is a card you confirm or something HQ does at once (a message with files counts as untrusted
  input, so it asks first unless you let *Starts or sends* act after untrusted input).
- **Not sure**: HQ asks you once, in plain words in the conversation: "Is the utility contract
  for the rental house or private papers?" It names up to three projects, and under the question
  you see the files that go with your answer. There is nothing to tap: just write back, for
  example "the rental house". The files go along with your answer and HQ passes them on as above.
  HQ remembers your answer, so that kind of item goes to the project you named without asking
  again. An answer that names none of the projects, or two of them, or says "not", remembers
  nothing and leaves the files with HQ.
- **No fit**: the item stays with HQ, unfiled. HQ never guesses between two projects.

Under the text, **Learned from your answers** lists the topics you picked this project for when HQ
asked, with the date. HQ sends similar items here without asking again. A topic lives on one
project at a time: picking another project for it later moves it. **Forget** removes one, and HQ
asks you again next time. The line under an answered question links here (**Change in project
settings**). Only you can change either part: HQ cannot write what routes work to a
project. HQ also never continues work you are typing in, or work a mission holds. It starts
something new instead.

## Session defaults

A project can say what its new sessions start with: an agent, that agent's model and reasoning
effort, and whether permission prompts are skipped. Set them under **More options** on New
project, or later on the project's **Session defaults** tab in **HQ → Projects**.

On **New session**, choosing the project preselects them, marked *project*, and a line under the
project list says what the project starts as. What you pick on the form always wins for that
session; anything the project leaves unset follows your global defaults. A project's *skip
prompts* applies only once the project list has loaded, and never to an agent that cannot skip.
A session HQ proposes starts from the same preselection (model, effort and skip prompts), shown
on its card for you to confirm. The defaults are only a preselection: missions, automations and
other launches don't read them.
