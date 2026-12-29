---
name: runbooks-safe-to-paste
description: Use when writing or reviewing a runbook, README or migration guide whose shell commands somebody will copy and paste, especially with sudo, SSH, credentials or rollback steps.
---

# Runbooks that are safe to paste

`bash -n` and a rendered page prove very little. The commands below all parse, or nearly do, and do
the wrong thing.

## Placeholders

`<` and `>` are redirections:

```bash
cp versions/<new> current     # reads a file called "new", then writes to "current"
```

Use variables, set once at the top:

```bash
host=app.example
new=1.4.2
ssh "admin@${host}" 'systemctl is-active myservice'
```

Make a forgotten value stop the command: `"${new:?set new first}"`.

## Failures that carry on

- `( set -e; build; checksum ) || cleanup` ignores `set -e` inside the brackets, so `checksum` runs
  after a failed `build`. The same happens inside `if` and `&&`. Put the steps in a script, or check
  each one.
- `local x=$(cmd)` and `export x=$(cmd)` hide the failure of `cmd`. Assign on a separate line.
- `upload && install; rm -rf "$tmp"` returns the status of `rm`.
- `build | tail` returns the status of `tail`, unless `pipefail` is set.
- A pasted block is not a script. After a failed line, the shell runs the next one. For anything
  destructive, give one script instead of ten lines.

## What the pasted block leaves behind

`trap … EXIT`, `set -e`, `cd` and variables stay in the reader's shell. The trap runs hours later,
with whatever `$tmp` contains by then. Wrap the block in `( … )` or `bash -c`, or ship a file.

## Input that goes missing

A here-document replaces piped input. In `echo "$json" | python3 - <<'PY'`, the program sees empty
input. Pass the data as a file or an argument.

`ssh` inside a `while read` loop eats the rest of the list. Use `ssh -n`.

## Where and as whom

State for every block: which machine, which user, which directory. Then check that:

- `sudo` over a non-interactive `ssh host '…'` can work at all. If it needs a password, it can't
  without a terminal.
- The check afterwards runs on the machine you changed, not on the one you typed on.
- A filename is not put inside `sudo sh -c "…"`. A quote in the name becomes a command. Pass it as
  an argument.

## Secrets

- Not in the command line. Other users can see it in the process list, and it stays in the history.
- Not in the output. A diagnostic that prints a whole response or config prints its tokens too.
  Print only the fields you need.
- Temporary files: mode 600, removed on success and on failure.

## Steps that destroy or replace something

1. Check the exact condition immediately before the change, on the same machine.
2. Name the target in full. No wildcard, no "the current one".
3. Check the result: does the service answer, not "did the command return 0".
4. Write down the way back, and try it. Restoring the old program while the new service definition
   stays in place is not a rollback.

`rsync --delete` of a whole directory also removes what was set up on the target since the last
copy. List what the target owns, and exclude it.

## Try it

Run the exact block in an empty directory, with the dangerous commands replaced by functions that
print their arguments:

```bash
ssh() { printf 'ssh'; printf ' [%s]' "$@"; echo; }
```

Then make one step fail and confirm that nothing after it runs. Run it again with a placeholder left
unset.
