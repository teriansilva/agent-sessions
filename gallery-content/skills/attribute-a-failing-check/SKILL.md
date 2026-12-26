---
name: attribute-a-failing-check
description: Use when a test, lint or CI check is red and you must decide whether the change caused it, the base branch was already broken, or it is flaky.
---

# Attribute a failing check

There are four possible causes: the change, the base branch, the environment, or a flaky test. Each
needs its own evidence. "It is not in my diff" and "it passed when I ran it again" are not enough
on their own.

## 1. Get the real diff

Compare with the merge base, not with the tip of the base branch:

```bash
git fetch origin
BASE=$(git merge-base origin/main HEAD)
git diff --stat "$BASE" HEAD
```

`git diff origin/main HEAD` shows newer commits on main as if your branch had deleted them.

If the head is itself a merge of main, look at `git log -1 --format='%H %P'` and compare against
the parent that came from main.

## 2. Read the failure before you label it

- **Exit 137** means the process was killed with SIGKILL, often for memory. It is not a test result.
- **"Cancelled"** on a commit that is no longer the head usually means a newer push replaced it.
  Check the current head first.
- **A missing name that is clearly in your source** means the run imported another copy. Print the
  module's path.
- **No output and exit 0** may mean nothing ran. Some linters and type checkers succeed after
  ignoring the paths you gave them. Look for the number of files or tests.

## 3. Was the base already broken?

Run the same command on the merge base, in a separate worktree with the same environment. Then
compare the **names** of the failing tests, not only how many there are. Two runs can both have
three failures and share none of them.

- In both sets: already broken.
- Only on your branch: yours until shown otherwise, even if you never touched that test file. A
  changed helper, config, fixture or dependency can break a test from a distance.
- Only on the base: you fixed it, or it is flaky.

If the test already has a fix on main, check whether your branch contains it:
`git merge-base --is-ancestor "$FIX" HEAD`. If not, update the branch instead of fixing it again.

## 4. When you may call it flaky

Have all three:

1. The test passes alone, more than once, on the same commit.
2. The failure is a generic timeout or a missing element, not a wrong value.
3. Nothing you changed is on the path the test exercises. Say what you checked.

A wrong value is a bug until explained, even if it appears once in twenty runs. A test that fails
only under parallel load may have found a real race.

If the same test starts failing everywhere at one moment, on unchanged code too, look for a fixed
date in its data before you blame load.

## 5. Green on your branch is not green after the merge

If the base has moved, look at the combination:

```bash
git merge-tree --write-tree origin/main HEAD
```

A clean merge can still be wrong: main may have renamed something you call, or added a caller of
something you changed. Test the merged tree when both sides touch the same behaviour.

## Report

Name the failing tests, the cause you assign, and the evidence for it. If you could not read the
log, write "cause not established". Never re-run until it is green without saying that you did.
