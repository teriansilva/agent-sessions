---
name: review-fail-closed-checks
description: Use when reviewing a validator, permission check, safety gate or CI check, or any code that decides based on "nothing found", to find the inputs that make it pass without checking anything.
---

# Review checks that must fail closed

A gate usually works on the bad input its author thought of. It fails on input that is missing,
empty or unreadable. Look for ways to pass without being checked.

## Absent is not unreadable

A reader that returns an empty list for "no such file" and also for "could not read the file" is
fine for display. It is dangerous for decisions: "no active grants" lets the delete go ahead.

1. Find the readers that return `[]`, `{}`, `None` or `False` on an error.
2. For each caller, ask what an empty answer allows.
3. Where it allows something, require three outcomes: found, absent, unreadable. Unreadable must
   refuse.

Quiet offenders:

- `os.path.exists` returns `False` when a parent directory can't be searched. `[ -e path ]` does
  the same.
- `pgrep ... || true` turns "the check failed" into "nothing is running".
- `if [ "$(helper)" = true ]` treats a crashed helper as "not true". `set -e` does not catch it.
- Opening a missing database may create an empty one, and the next read reports that nothing exists.

**Test it with a real failure.** Make the file unreadable, corrupt it, or replace it with a
directory. A test that mocks the reader to *raise* exercises a handler the real code may never
reach, because the real reader swallows the error itself. If the tests run as root, removing read
permission changes nothing, so use one of the others.

## Passing on nothing

Take a valid input. Break one thing at a time, and expect each version to be refused:

- Remove a whole collection: no `rows`, no `samples`. A loop over `data.get("rows") or []` accepts
  it.
- Leave the collection present but empty.
- Declare an item and leave out its result.
- Blank values: `""`, only spaces, `null`, an all-zero ID.
- `NaN` and `Infinity`. Python's `json.loads` accepts both, and `NaN` counts as a float. `<`, `>` and
  `==` with it are always false, so `if value > limit: refuse` lets it through.
- A repeated key. Most JSON parsers keep the last one without a word.
- The text `"false"`, which is true in many languages.
- An unknown version number. It must not be read as the current version and written back.

One test that blanks a field does not cover a missing field. They are separate cases.

## Failing for the wrong reason

A check that expects a refusal must confirm the refusal came from the rule being tested. "File not
found" is not "access denied": if the test file was never created, a sandbox test passes without
testing the sandbox. Prove the target can be reached from outside first. A dangling symlink exists
as a link but leads nowhere, so resolve it.

The same goes for a check that greps the output of a command that failed, and for a CI step that
matched no files.

## Does the gate see everything?

Compare what it promises with what it loads. A strict scan of `docs/` says nothing about a file in
`legal/`. List the inputs it actually opened, and make it fail when that list is empty.

## Report

For each finding, give the exact input, the result it got and the result it should have had. Then
say what trusts that result: a merge, a delete, an approval.
