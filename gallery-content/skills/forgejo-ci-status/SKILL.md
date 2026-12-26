---
name: forgejo-ci-status
description: Use when reading CI results from a Forgejo server over its API, for example to decide whether a commit is green or to find the run behind a failed check.
---

# Read CI status from Forgejo

The API looks like GitHub's but differs in ways that produce wrong answers rather than errors.
Checked on Forgejo 15 and on a 17 development build. Other versions may differ, so look at
`/swagger.v1.json` on your server for the routes it has.

## Is this commit green?

```
GET /api/v1/repos/{owner}/{repo}/commits/{sha}/status
```

- The overall verdict is `state`. The entries in `statuses` call the same thing `status`. Some
  versions have been seen using `state` there too, so accept both, and fail if neither is present.
- `total_count` in the body is the length of the page you received. The real number is in the
  `X-Total-Count` response header. Compare the two before you say "all checks".
- `/statuses/{sha}` is the **history**: old pending and failed entries stay next to the newer
  success. Don't judge from it without taking the newest entry per context.
- An empty result is not green, and does not mean that no CI ran. A workflow can run without
  publishing a status. Look at the runs as well.
- `success` covers only the checks that have reported. If you know which checks are required, look
  for them by name.

Check that the `sha` in the answer is the commit you mean, and that it is still the head of the
pull request.

## Find the run behind a check

The number in a check's link, `/actions/runs/1234/jobs/0`, is the run's number **within the
repository**. The API's run ID is a different number. Asking for `/actions/runs/1234` gives a 404 or,
worse, an unrelated run.

```
GET /api/v1/repos/{owner}/{repo}/actions/runs?run_number=1234
```

Use the `id` from that answer for further calls. First check that `index_in_repo` is the number you
asked for, and that `commit_sha` and `workflow_id` are the ones you expect.

- The commit field on a run is `commit_sha`. Filtering your results on `head_sha` finds nothing and
  looks like "no runs".
- Each run contains the full `event_payload`. Pick out the fields you need instead of printing the
  answer.
- Listing runs without a filter can take very long on a busy repository. Filter by `run_number` or
  `head_sha` in the query, and set a timeout.
- `/actions/tasks` lists jobs, but calls the list `workflow_runs`. Its `id` is a job's, not a run's.
  Check that a query parameter exists before you rely on it: an unknown one is ignored, and you get
  every job.

## Logs

Newer versions have `/actions/runs/{id}/logs` and `/actions/jobs/{id}/logs`. Older ones have no log
route. There, the page in the browser needs a login session, and a 200 answer may be the login form.
If you can't read the log, say that the cause is unknown.

## "Has been cancelled"

This is reported as a failure. The usual reason is a newer push that replaced the run. If the head
has moved, look at the new commit. If it has not, somebody or something stopped the run, and it
needs to run again.

## Waiting

Poll one commit's status, not the list of runs, and leave at least 30 seconds between requests.
Read the head again each time. Stop when the head changes, when every expected check has finished,
or when your time limit is reached, and say which of the three it was.
