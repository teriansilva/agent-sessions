---
name: review-races-and-retries
description: Use when code enforces a limit or permission before acting, or performs something that must happen at most once (payment, message, launch, delete) and can be retried, cancelled or lose its response.
---

# Review races and retries

Two questions find most of these bugs. What can change between the check and the act? What does the
caller believe when the answer never arrives?

## Check, then act

Find the read that allows the action and the write that performs it. Anything between them is the
window: a lock released, an `await`, a second process, an upload, a queue.

Look for:

- **A limit checked by count, then an insert.** Two requests both read "4 of 5". An ordinary
  transaction does not prevent this at the default isolation level of most databases. The check and
  the reservation must be one operation.
- **An in-process lock guarding something shared.** It does nothing for a second instance.
- **A permission read before waiting for a lock.** It may have been withdrawn during the wait. Read
  it again after you hold the lock, and make withdrawal take the same lock.
- **A check before the last `await`.** Repeat it after that `await`, immediately before the effect.
- **A limit spread over begin, upload and commit.** Pending work has to count too.
- **A version read separately from the data.** The version sent back must come from the same read
  that produced the payload. Otherwise a stale payload carries a fresh version.

Sequential tests cannot find any of this. Force the bad order rather than hoping for it: put a
barrier after the read so that both callers have passed the check, then release them.

```python
gate = threading.Barrier(2, timeout=5)
real_check = store.has_room

def check_then_wait(*args):
    allowed = real_check(*args)
    if allowed:
        try:
            gate.wait()      # hold until both callers have passed the check
        except threading.BrokenBarrierError:
            pass             # the other caller never got here
    return allowed
```

Patch it in, start two callers with a limit of one, and count what was accepted. Two is the bug.
With a correct fix the barrier times out, because the second caller can't pass the check, and one is
accepted.

Prefer a fix that makes the bad state impossible, such as a unique constraint, a conditional update
or a single owner, over a wider lock.

## At most once

An action has three outcomes, not two: **done**, **refused before anything happened**, and
**unknown**. Check that the code keeps the third one.

- Once the action is claimed or sent, an error, a timeout or a lost response means *unknown*. The
  message must not say "nothing was sent" and the button must not simply come back.
- **A timeout does not stop the work.** In Python, `asyncio.wait_for` around a thread returns while
  the thread carries on. `asyncio.shield` protects the inner task, not the caller waiting for it:
  the caller can still be cancelled and must rejoin the task.
- **Find out by reading, not by repeating.** "Send the same ID again to get the old answer" sends
  for real if the first attempt was never recorded. Reconciling needs a read-only lookup.
- **Record the intent before the effect, and the result after it.** Then stop the process between
  the two and see what a restart does.
- **The operation's ID must outlive what it created.** If the only record of the ID is the created
  row, deleting that row lets an old retry create it again.
- **A stored ID protects one tab.** A second tab makes its own ID for the same decision. Bind the
  operation on the server to the thing being decided.
- **Two steps need two results.** If "send" succeeds and "mark as answered" fails, retry only the
  second.
- **Undo everything or nothing.** Closing an item may also clear an alert. Reopening it must bring
  the alert back.
- **A replay must respect later changes.** Returning the stored result must not reveal something
  that has since been deleted or hidden.

## Report

For each finding, give the two operations, the order that breaks them, and what the user ends up
with: charged twice, over the limit, told the wrong thing. Say whether you forced the order in a
test or only reasoned about it.
