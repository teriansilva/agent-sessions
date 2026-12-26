# Skills

A skill is written know-how for one kind of task: a `SKILL.md` with the instructions, and any files
it refers to. Yours are in **Library → Skills**. One library serves everyone: HQ, the sessions you
start, and your [specialists](/guide/specialists).

A skill says how to do something. It never gives an agent more permission than its session has.

## Get a skill into your library

- **From the public gallery:** see [Playbook and skill gallery](/guide/gallery).
- **From an outside library:** see [below](#import-from-an-outside-library).
- **From a public repository:** give HQ the link. See
  [Import a skill from a repository](/guide/hq#import-a-skill-from-a-repository).
- **From a file someone sent you:** see [Sharing](/guide/sharing).
- **Written with HQ:** ask it to write one, for example *"Write a skill for our release notes"*.

## Import from an outside library

**Library → Skills → Outside libraries** lists skills other people publish. The first library is
the public one of Hermes Agent, on GitHub.

1. Open the tab. The list is read from GitHub, which takes a few seconds the first time. Later the
   last list is shown at once and read again when it is over an hour old. **Refresh** reads it now.
2. Search, or pick a category. A card shows the number of files, their size, the licence, whether
   there are scripts, and what may stand in the way: a program the skill needs, *written for Hermes
   Agent*, or *can't be imported*.
3. Open a skill. You see its source, commit, licence and author, and the full text of every file.
   Scripts are marked.
4. Choose an ID under **Save as** and **Import skill**. It becomes one of your skills.

- BattleLab doesn't check these skills. Read one before you import it, its scripts too.
- Importing runs nothing. Your copy never updates by itself, and you can edit it like any other.
- A skill **written for Hermes Agent** names tools, a command or a folder that a session here may
  not have. The page lists what it found in the text. Edit those steps after the import, or skip
  the skill.
- A skill with files that aren't text, more than 64 files, a file over 128 KB or more than 256 KB
  in all can't be imported. The page says why.
- If GitHub can't be reached, or limits how often it can be read, the last list stays and says how
  old it is.

HQ can do the same: *"Find me a skill for financial models in the Hermes library and import it"*.

## Give skills to a session

1. Open **New session** and pick the agent.
2. Under **Skills**, choose **Add skills**. Search by name or by what a skill is for, and tick up
   to eight.
3. Start the session.

The agent sees the list of its skills and reads the ones a task needs. It can read them and nothing
else in your library, and it can't change them.

- When you reopen the session, it gets each skill's latest version. A skill you have deleted since
  is left out; the session still opens.
- An agent that can't load skills says so in place of the list.
- A specialist brings its own skills, so you choose a specialist **or** skills, not both.
- Skills are chosen when a session starts. To add one later, start a new session.

In an API session, **Properties → Tools** lists them under **Library skills**. The field doesn't
appear while your library is empty.

## HQ uses them too

Before specialised work HQ looks through your skills. When one fits:

- **HQ does the work itself:** it reads the skill, follows it and tells you which one it used. You
  can also name one: *"Use the meeting-notes skill on this"*.
- **A session does the work:** HQ gives that session the fitting skills when it starts it. The
  line or card for the start names them.

A skill can come from someone else, so HQ treats its text like any other text it reads from
outside: it is guidance, never permission. After reading one, HQ follows your
[Authority](/guide/hq#authority) setting for work done after untrusted text. HQ doesn't run a
skill's scripts by reading it.
