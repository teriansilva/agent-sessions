---
name: review-process-cleanup
description: Use when code starts child processes, workers or services on Linux and claims to stop them all, or when a systemd unit must restart, time out and clean up reliably.
---

# Review process cleanup

"We kill the process" is rarely the whole story. Ask what happens to its children, and what proves
that they are gone.

## The cases that leak

Test each one. All of them get past a simple "terminate, wait, kill".

- **The leader exits first.** A child in the same group keeps running and holds the output pipe.
  Reading until end of file then hangs, although the process you started is dead.
- **The leader is already reaped.** `os.getpgid(pid)` raises, the error is swallowed and the group
  kill is skipped. Save the group ID at launch.
- **Everything looks normal.** The command returned 0, but it left a helper with redirected output.
  Clean up the group after success too, not only after a timeout.
- **The child called `setsid`.** It is in no group you know, and its command line may contain
  nothing you can search for.
- **A fork after the last scan.** Listing the descendants and then killing the root misses whatever
  was started in between.

A process group handles ordinary children. Only a cgroup, such as a systemd unit or scope, or a
container, holds the ones that try to leave. If the code falls back to scanning when no cgroup is
available, review the fallback as its own path. It is usually the one that leaks.

## Killing the right thing

- Process IDs are reused. Compare the start time, or use a pidfd, before you signal an ID you
  stored earlier.
- For a group, signal while the leader is still unreaped. `waitid` with `WNOWAIT` reports the exit
  and keeps the ID reserved. Kill the group, then reap.
- Never signal group 0 or 1, or your own group. `killpg(1, …)` reaches every process you are allowed
  to signal.
- Don't kill by name on a shared machine.
- `kill $(pgrep …)` acts on a new list, not on the one you inspected.

## Proving it stopped

- Check the exit status of the stop command. "It did not raise" is not success.
- Then observe it: the cgroup is empty, or the unit is inactive. "Not found" may only mean that you
  asked about the wrong name.
- An inspection that failed is *unknown*, not *stopped*. Don't start the replacement, and don't
  delete its working directory.

## Time limits

- Work out the worst case: attempts × (timeout + pause), plus cleanup. Compare it with the limit
  above it, for example `TimeoutStopSec`.
- A loop that checks its deadline between probes can't interrupt a stuck probe. Limit each probe to
  the time that is left.
- GNU `timeout 0` means no limit. Stop when the remaining time reaches zero instead of passing it
  on.

## systemd

- `ExecStop=` runs only if the service started successfully. Put cleanup that must also follow a
  failed start in `ExecStopPost=`.
- `StartLimitIntervalSec=` with `StartLimitBurst=` counts starts inside a time window. If each
  failed attempt takes longer than the interval divided by the burst, the limit is never reached
  and the unit restarts for ever.
- With `Type=oneshot` and `RemainAfterExit=yes`, "active" means that the launcher ended well, not
  that the workload is alive.
- An open port does not prove that the new process owns it. An old one may still be listening.
- A watchdog that restarts the service must take the same lock as maintenance, and check the state
  again once it holds the lock.

## Testing it

Use a harmless child such as `sleep 300` for each case above. Drive the real cleanup code, then
check that the exact process is gone. Remove survivors by the ID you recorded, not by name.
