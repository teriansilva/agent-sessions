# Artifact repositories

An **artifact repository** is a named collection of artifacts that this BattleLab hosts: design
assets, test reports, release builds, anything you want to keep together under one name. Every
item in it is a frozen **revision**, exactly like an artifact's, so a repository never changes
under you: adding a new version adds a new revision.

Open **Library → Artifacts → Repositories**. The tab beside **My artifacts** lists the
repositories hosted on this BattleLab, each with its number of items and the storage it uses.

A repository lives on the BattleLab that hosts it. You can give a **paired BattleLab** (see
[Working with another BattleLab](/guide/federation)) access to **read** one of your repositories:
it lists the items and copies the ones it opens. Nothing leaves this machine until you give access.

::: info Coming later
Letting a paired BattleLab **add** items to your repository (Contribute), and agents listing and
fetching repository items themselves, are later steps.
:::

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
  hidden files, no key files, no archives, and a file with a secret in it refuses the whole publish.
- It makes the artifact (with its usual private link) **and** the repository item, together. If
  the repository is full or doesn't exist, nothing is published, and the agent hears why.
- Publishing the same artifact again into the same repository adds a **new revision** of its item.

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

On a repository's page, **Who has access** lists the paired instances that can read it. Select
**Give access…**, pick the instance, and choose until when: 30 days, 90 days (the default) or
1 year.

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

## Storage

- A repository counts each file it holds **once**, however many items or revisions name it.
- Repository files count toward the store's total (**Settings → System → Artifacts**) along with
  your artifacts, again once per file, whoever holds it.
- When adding something would put a repository over its 2 GB, nothing is added and you see why.
