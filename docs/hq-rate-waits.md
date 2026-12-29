# Measuring HQ waits for the AI endpoint

For #2483 P0, use the signed-in `GET /api/perf` snapshot to check whether this BattleLab's
automatic model requests overlap the operator's rate-limited HQ questions. The probes add no
polling. They change no priority, timeout, admission or retry.

## Reading the numbers

| Field | Meaning |
|---|---|
| `hq_rate_wait_ms.count` | HQ wait episodes in the retained window. This is the denominator. |
| `hq_rate_wait_ms.p95` | 95th percentile of elapsed wait time in milliseconds. |
| `hq_rate_wait_overlap_pct.mean` | Percentage of episodes overlapping at least one same-endpoint background attempt. Each episode contributes 100 or 0. |
| `hq_rate_wait_background_calls.mean` | Average number of overlapping HTTP attempts per episode, including episodes with zero. |

Use **14 days** of observations with #2480 and these probes running. Consider a separate
priority change only if overlap is **above 10%** and p95 is **above 10,000 ms**. Report the
dates, number of episodes and both readings. Overlap alone cannot establish that BattleLab
caused the refusal. Other clients and other processes are invisible to this measurement.

The snapshot is local to this process. Each metric retains up to 2,048 recent numeric
observations. Restarting or resetting the probes clears the window. An absent metric means
there is no sample. Record any restart, reset or rollover and describe partial coverage
explicitly. Never add counts from overlapping snapshots or average percentiles across them.

## What counts

One episode starts at the first actual retry pause for an HQ request, typed or spoken.
It ends when that request returns, gives up, raises or is cancelled. This wall time includes
the retry requests, including time spent waiting for the final model response. Several 429s
for one request still count once. A quota refusal without a pause, a one-shot request and
the chat agent's independent retry loop contribute no episodes.

An attempt counts if it was in flight at the start or starts during the episode. Each actual
chat-completion POST counts separately, including retries with optional fields removed.
A rejected admission sends nothing and adds nothing. An attempt can overlap two waiting
questions. Matching uses the normalized endpoint origin and a key fingerprint in memory.
No endpoint identity, credential, prompt or response appears in these metrics.
At most 64 active endpoint identities are tracked. When all slots are occupied, work on
additional identities goes unmeasured. An identity leaves the registry as soon as its last
attempt and wait have both ended.

The explicit background entry points cover scheduled session reviews and first titles,
auto-sort, clustering, the orchestrator, the supervisor's regular, early and woken passes
(including judges and questions), new-mission objective proposals, automatic debriefs,
the dashboard's automatic Recent work refresh, memory capture, HQ dispatches and the
concurrent turn watcher.

Manual reviews, manual sort or clustering, manual orchestrator passes and Regenerate stay
interactive. So do HQ answers and inline notes, call judges, Pulse Ask, handoff briefs and
template suggestions. The transport's thinking flags and the model-context reset decorator
serve other purposes. Neither decides this classification.

See `tests/test_model_wait_integration.py` for the inventory and the transport checks.
