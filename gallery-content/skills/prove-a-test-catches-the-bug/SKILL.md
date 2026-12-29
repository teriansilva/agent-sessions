---
name: prove-a-test-catches-the-bug
description: Use after writing or reviewing a regression test, to prove it fails on the old code for the right reason and that the run tested the code you think it did.
---

# Prove a test catches the bug

A passing regression test shows that the new code satisfies it. It does not show that the old code
would have failed it. Do two things before you rely on one: make sure the run imports the right
code, then watch the test fail on the broken version.

## 1. Check which code is under test

Print where the package comes from, with the exact interpreter and flags the tests use:

```bash
.venv/bin/python -c "import yourpkg; print(yourpkg.__file__)"
```

The path must be inside the checkout you are testing. If it isn't, every earlier result from that
environment is worthless, green ones included. A stale copy that happens to be compatible gives
green runs of the wrong code and no warning.

Common causes:

- An editable install that points at another checkout.
- `uv run pytest` picking up a `pytest` from `PATH` because the project environment has none. Call
  `.venv/bin/python -m pytest` instead.
- An inherited `VIRTUAL_ENV`.
- Child processes started with `python -I`. They ignore `PYTHONPATH`, so setting it fixes the
  parent and leaves the children on the old code. Repeat the check above with `-I`.
- A scratch script named like a standard library module (`json.py`, `inspect.py`), or sitting next
  to one.
- In a JavaScript workspace, a symlinked `node_modules` from another checkout. Its workspace
  packages resolve to that other checkout's source.

## 2. Watch it fail on the old code

Keep the new tests and put back only the old production files, in a separate worktree:

```bash
git worktree add --detach ../probe HEAD
cd ../probe
git checkout "$BASE" -- src/the_fixed_file.py
```

`BASE` is the commit before the fix. Repeat step 1 in the new worktree. Then run the named tests.

The failure counts only if it is the bug's own symptom: the wrong value, the duplicate row, the
missing refusal. These do not count:

- An import, collection or fixture error.
- `AttributeError` because the test calls a helper that only exists in the fix.
- A failure because the test stubs something the old code never used, so the old code reached a
  real dependency.

If the fix is one condition, inverting that condition is quicker than restoring the file. Commit
first if you do it in your own checkout: restoring a file also discards uncommitted work in it.

## 3. Check claims about "every" place

If the change says that all call sites, every route or each path is covered:

1. Search for all of them yourself.
2. Break one that the new test does not obviously exercise.
3. Run the whole test file.

If it stays green, the claim is not tested. Report which one survived.

## 4. Add a control

Run one case that should pass on both versions, such as the normal request next to the refused
one. Without it, a test that fails for everything looks like proof.

For a hang, run each probe in its own process with a timeout. In Python,
`subprocess.TimeoutExpired.stdout` can be bytes even with `text=True`, so decode it before you
compare it.

## 5. Clean up and read the result properly

- Remove the probe worktree, run the real tests again and check that `git status` is clean.
- If the project's config already passes `-q` to pytest, adding another `-q` hides the "N failed"
  line. Use the exit code, or run with `-o addopts=""`.
- A pipe such as `pytest | tail` returns the exit code of `tail`. Write the output to a file and
  keep the test's own exit code.

## Report

Say which tests failed on the old code and with what message, that they pass on the new code, and
what you did not check. If an early run used the wrong code, say so. Do not replace it silently
with the later one.
