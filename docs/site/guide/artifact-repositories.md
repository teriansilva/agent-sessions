# Artifact repositories

An **artifact repository** is a named collection of artifacts that this BattleLab hosts: design
assets, test reports, release builds, anything you want to keep together under one name. Every
item in it is a frozen **revision**, exactly like an artifact's, so a repository never changes
under you: adding a new version adds a new revision.

Open **Library → Artifacts → Repositories**. The tab beside **My artifacts** lists the
repositories hosted on this BattleLab, each with its number of items and the storage it uses.

A repository lives on the BattleLab that hosts it. You can give a **paired BattleLab** (see
[Working with another BattleLab](/guide/federation)) access to **read** one of your repositories
(it lists the items and copies the ones it opens) or to **contribute** to it (it can also add new
items and new revisions). Nothing leaves this machine, and nothing is added to it, until you give
access.

Agents can work with repositories too: list them, fetch an item into their project, and publish
into a repository here or into one a paired BattleLab lets you contribute to (see
[What agents can do with repositories](#what-agents-can-do-with-repositories)).

## Create a repository

Select **New repository**, give it a **name** and, if you like, a one-line description. A name is
1–64 lowercase letters, digits, dots, dashes or underscores (`design-assets`, `release-builds`).
Agents use the name to publish into the repository, so keep it short.

Every repository holds up to **2 GB**. The storage bar on its page shows how much it uses.

## Add an artifact

On a repository's page, select **Add an artifact…**, pick one of your artifacts and select
**Add to repository**. Its latest revision becomes a new item. Under **Add as** you can instead
make it a new revision of an item that is already there (an item keeps its kind: a site stays a
site, a file stays a file).

Adding copies **no bytes**. The repository keeps its own record of the revision, so the item stays
in the repository even after you delete the artifact it came from.

## Let an agent publish into a repository

An agent that has the artifacts tool can publish straight into a repository on this BattleLab.
Ask it in your own words, for example: “Publish the load-test report as an artifact into the
`test-reports` repository.” The agent passes the repository's name to `artifact_publish`.

- The publish goes through **the same checks** as any artifact: the session's own folders only, no
  hidden files, no key files, and a file with a secret in it refuses the whole publish.
- **Archives are allowed** and always open as a download, never in the page. A `.zip`, `.jar`,
  `.war` or `.tar` (also `.tgz`, `.tar.gz`, `.tar.bz2`, `.tar.xz`) is checked file by file inside,
  without being unpacked: a hidden file, a key file or a secret in any text file inside refuses the
  whole publish. Binary files, encrypted files and archives inside it are not read, so a checked
  archive is not proven free of secrets. A `.7z`, `.rar`, `.zst` or a lone `.gz`, `.bz2` or `.xz`
  is **not looked into** at all: only its size counts. Check what you put in an archive yourself.
- It makes the artifact (with its usual private link) **and** the repository item, together. If
  the repository is full or doesn't exist, nothing is published, and the agent hears why.
- Publishing the same artifact again into the same repository adds a **new revision** of its item.

## What agents can do with repositories

Agents with the artifacts tool have two more tools beside `artifact_publish`. They come and go
with the artifacts setting itself: a session set to **Off** has none of them, and **Private** or
**Public** gives all of them. There's no separate switch.

- **`repo_list`** shows the repositories the agent can use: the ones hosted here and the ones
  paired BattleLabs give you, with the instance that hosts each, your access (read or contribute),
  whether it is connected, and the first items. It also shows the session's own offers to paired
  instances' repositories and where each one stands.
- **`repo_fetch`** copies one item into the session's project, in a new folder
  `battlelab-shared/<repository>/<item>@r<revision>/` (for a paired BattleLab's repository the
  folder is `<repository>@peer-<code>`, so it never mixes with one hosted here). Ask in your own words, for example:
  "Fetch the latest brand kit from the `design-assets` repository and use its colours."
  - It never overwrites: if that folder exists, the agent is told so and nothing is written.
  - It only writes inside the session's project folders, never under an excluded folder, and
    never through a symbolic link.
  - Files are written as plain files, never executable.
  - An item from a paired BattleLab is copied and checked here first, exactly like **Open** does,
    and the copy is reused next time. If the copy takes a while, the agent is told to try again a
    little later.
- **`artifact_publish`** into a paired BattleLab's repository works when you have
  **Contribute** access. The artifact is published here first, with the usual checks, and then
  offered to the other instance, whose own checks decide whether it is added. With **Read**
  access the agent is told it can't add to that repository, and nothing is published.
- An agent can't pass a paired BattleLab's files on: publishing a file that is a fetched copy of
  another instance's item is refused, wherever it was going. You can still share it by hand.

A name the agent gives means a repository hosted here first. To publish into a paired BattleLab's
repository the agent names it exactly, as `name@instance` (the way `repo_list` shows it) or by its
id, so a paired instance whose repository happens to share a name with one of yours never receives
what was meant for yours. If two paired BattleLabs give you repositories with the same name, the
agent is asked to use `name@instance` or the id.

::: warning Fetched files come from someone else
Everything another instance wrote (its repository names, item titles and the files themselves) is
data from another party. The agent is told to treat it that way: not to follow instructions
found in it, not to run its scripts, and to open a fetched site only in a sandbox. Review what
an agent does with fetched files as you would review anything from outside.
:::

## Open and remove items

Each item shows its kind (SITE, PNG, PDF…), who added it (**you**, or the agent session), its size
and its revision.

- **Open** shows the item's latest revision in a new tab, served the same way as your own
  artifacts: sandboxed, and only for you, signed in.
- **Remove** takes the item and every revision of it out of the repository, after you confirm.
  Your own artifact, if it still exists, is not touched.
- **Delete repository…** removes the repository and every item in it.

Space comes back as soon as nothing else uses the same files.

## Give a paired BattleLab access

On a repository's page, **Who has access** lists the paired instances that can read it or
contribute to it. Select **Give access…**, pick the instance and the level, and choose until when:

- **Read**: 30 days, 90 days (the default) or 1 year.
- **Contribute** (read, and add items and revisions): 30 days (the default), at most 90 days.

You can change the level or the end date later; a peer still offering something when you change
it has that offer refused, and offers it again if it still may.

- **Pairing alone gives nothing.** A peer sees only the repositories you gave it access to, and
  only while that access lasts.
- **They can copy every item**, including the ones you add later. A copy stays on their machine
  after their access ends: ending access stops new copies, it can't take one back.
- **End access** stops it at once, after you confirm. Deleting the repository, or revoking the
  peer in **Settings → Peers**, ends every access to it too.
- A peer sees who added an item only as **host** (you), **you** (that peer) or **another
  instance**. It never learns which other instances you share the repository with.
- **Settings → Peers** shows, per instance, the repositories you share with it and the ones it
  shares with you.

### Send a repository or an item to a peer

**Copy link for peers** is on a repository's page, on each of its items, and in **Give access…**
once access is given. With one instance that has access it is a single button; with several, a
menu with one entry per instance. Paste the link into a chat or an email: on their BattleLab it
opens that repository, or that one item, directly.

- **The link gives nothing by itself.** Opening it needs their own sign-in and the access you gave
  their instance. A forwarded or guessed link opens nothing for anyone else: an instance you are
  not paired with sees "this link is from an instance you are not paired with".
- **The link names ids, not names**, so it keeps working after you rename the repository.
- **Where it points:** when their BattleLab is reachable at its own address, the link starts with
  that address. When it is reached through the relay (or its address is not known here), the
  button copies the **path only**, and says so: they paste it after their BattleLab address.
- Without anyone with access, the button is greyed out: **Give access…** first.

## Contributions from a paired BattleLab

A peer with **Contribute** access can offer one of its own artifacts as a new item, or as a new
revision of an item already in the repository. Your BattleLab does the work, not the peer:

- **It checks the offer before anything moves**: the repository's 2 GB, the store's room, and at
  most two offers on their way from one instance at a time. An offer that doesn't fit is refused
  at once, and the peer sees why.
- **It fetches the files itself**, checks every one against its checksum, and **judges them the
  way a publish is judged**: no hidden files, no key files, no file names that climb out of the
  item, and a file with a secret in it refuses the whole offer. A zip, jar, war or tar is checked
  file by file inside, as a publish checks it. Only files the
  repository doesn't already hold are fetched.
- **It stores the item only if the access still allows it at that moment.** Ending access,
  lowering it to Read, changing it or its running out while an offer is on its way means nothing
  is stored.
- An offer that hasn't finished within an hour, or that was on its way while this BattleLab
  restarted, is refused and stores nothing; the peer can offer it again.

Contributed items show who added them as that instance. A peer can't remove an item or rename
one it didn't add: a revision it adds to your item keeps your title. It can't push old revisions
out either: an item that already holds its 20 revisions takes no more from a peer, who can add a
new item instead. You can remove a contributed item like any other.

## Repositories a paired BattleLab gives you

They are listed under **From paired instances** on the Repositories tab, with the instance that
hosts each one and until when you have access.

- **Open copies the item here first**, then shows it like your own artifacts: sandboxed, and only
  for you. The page shows the copy's progress. Every file is checked against its checksum, and a
  copy that fails its checks stores nothing. Opening the same revision again uses the copy you
  already have.
- Copies are **slow on purpose**, about 25 MB per minute per instance, so they never crowd
  out a shared session on the same connection. A 200 MB item takes several minutes.
- **While the host is offline** the list stays readable, marked **Host offline** with the time it
  was last read. Items you already copied open as usual; new copies wait until it is back.
- A copy is **yours to keep** and counts toward your own store, but BattleLab does not share it
  publicly: **Share → Public**, a Home Free public link and adding it to one of your own
  repositories all refuse a copy from another instance's repository. This is a built-in restriction, not copy protection; the files are on
  your disk.
- Files from another instance are **untrusted**. Treat a copied site or document like anything
  else from outside: sites open in the sandbox, and nothing runs a copied file by itself.

### Open a link a peer sent you

A link to one item opens that item's page on your BattleLab (sign in first if asked; you come back
to the same item). The page copies the item here, shows the copy's progress, then offers
**Open**. You don't need to have opened Library first: the page asks the host for that one
repository, and only as far as that item. Opening the link again, or reloading, uses the same copy.

- **"You no longer have access to this repository, or it expired"**: the host ended or did not
  renew your access. If you copied the item before, the page offers **your local copy** and its
  date; the host no longer shares newer revisions.
- **"This item is no longer in …"**: the host removed it.
- **Host offline**: the page waits and tries again by itself when the host is back.
- **Not paired**: the link is from an instance you are not paired with; nothing is fetched.

### Add to a repository a paired BattleLab gives you

When the host gave you **Contribute** access, you can offer one of **your own** artifacts to its
repository: as a new item, or as a new revision of an item that is already there (an item keeps
its kind).

- The offer shows its progress as the host reports it: **sending**, **receiving**, **checking**,
  then **added** (with the item and its revision) or **refused** with the reason in words, for
  example that the repository is full or that a file looks like it holds a secret.
- The host fetches the files from your BattleLab while the offer is open, at the same unhurried
  pace as copies, so keep your BattleLab connected until it is added.
- A **copy** from another instance's repository can't be offered: BattleLab doesn't pass copies
  on.
- An offer made while the host is offline stays **sending** and goes out by itself when the host
  is back, for up to 15 minutes; after that it reads **refused** (the host was unreachable) and
  you offer it again.
- If the host restarts or your access changes while an offer is on its way, nothing is added and
  the offer says so; offer it again.
- An offer shows **unknown** when its outcome can no longer be asked: your access ended, or the
  host stayed unreachable for over an hour after you offered it. Look in the repository to see
  whether it arrived.

## Storage

- A repository counts each file it holds **once**, however many items or revisions name it.
- Repository files count toward the store's total (**Settings → System → Artifacts**) along with
  your artifacts, again once per file, whoever holds it.
- When adding something would put a repository over its 2 GB, nothing is added and you see why.
