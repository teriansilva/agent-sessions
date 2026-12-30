# Product limits: the register

Every count, duration or size a person can run into, with its reason. It exists because of rule 7
of the product philosophy (every restriction needs a documented justification) and is worked
through in #2994.

- **What belongs here:** a limit on what somebody can do. Page sizes, request bytes, retry counts
  and timeouts do not, unless a user can run into one.
- **Adding or changing a limit:** update its row in the same PR. A limit without a reason in the
  "Reason" column is not merged.
- **"None found"** means: not beside the constant, not in the invariant files, not in the issue that
  introduced it. "Agent's call" means an agent chose the number and the operator did not ask for it.
- **Verdicts:** *remove*, *setting* (the number becomes a default the user can change), *keep*.
  They are proposals until the phase named beside them has merged.

First pass: 2026-12-30. Not covered yet: sessions, artifacts, repositories, sharing and memory
(phase 5), and the limits other issues own (listed at the end).

## Rooms

The operator's decision on rooms (#2527, D4): "A room adds no limit of its own to what a session may
do." The counts below were described there as bounds on the room's own storage and transport, with no
measurement behind the numbers.

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Rooms | 500 | `rooms.ROOMS_MAX` | None found | create, in its transaction; `list_rooms` returns all, unpaged | none | remove (P1), page the list |
| Bots in a room | 50 | `rooms.BOTS_MAX` | None found. 50 is the size the page was measured at (`invariants/rooms.md`), not a point where it fails | adding a bot, own and paired | `test_rooms_federation_bots.py` | remove (P1) |
| Bots one message addresses | 20 | `rooms.MENTIONS_MAX` | None found | posting, from here and from a paired instance | `test_rooms.py` | remove (P1), the composer names the number |
| Paired instances in a room | 20 | `rooms.PEERS_MAX` | None found | inviting one, in the transaction that adds it | `test_rooms_receipts.py` | remove (P1) |
| Visitors in a room, all links together | 100 | `rooms.VISITORS_MAX` | Safeguard: people without an account fill the operator's room | a visitor's first message; half of it for readers' names | none by name | setting, per room (P4) |
| A paired instance's access to a room | 30 days, at most 90 | `rooms_fed.MAX_EXPIRY_S` | Agent's call, marked reversible (#2594, P3-D2) | inviting and extending; the receiver checks it again (`room_remote.py`) | `test_rooms_federation.py` covers expiry, not the maximum | any date or no end; default stays (P2) |
| Bots a paired instance brings | 0, 1 or 3 | `store.ROOM_BOTS_MAX`, `rooms_fed.BOTS_CHOICES` | Named as a guard against flooding the owner (#2597), but that is already bounded by the 20 unfinished turns per bot the owner takes | the grant, both ends | `test_rooms_federation_bots.py` | any number (P2) |

## Connections, webhooks and HQ's instructions

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Paired instances | 64 trusted | `federation/store.PEERS_MAX` | None found | trusting a peer, in its transaction | `test_federation_service.py` | remove (P1) |
| Webhooks | 100 | `webhooks.WEBHOOKS_MAX` | None found | create. **Also the relay's list:** `webhook_relay._relayed_ids` cuts silently at 100, and the Home Free agent accepts at most 100 in one `hook_sync` | none | remove (P1) for an instance with its own address; through the relay only once the sync is paged |
| HQ's standing instructions | 20 | `hq_initiative.INSTRUCTIONS_MAX` | None found | create, **and the schema check when the file is read** | `test_hq_initiative.py` | remove (P1). An older release reads a longer list as damaged and turns the feature off, so the release notes say so |
| Accounts per agent | 5 | `agent_account_store.MAX_ACCOUNTS` | Written: it bounds how often accounts are checked; "the operator expects two or three" | adding an account | `test_agent_account_store.py` | decide in P5: space the checks out instead |

## Automations and missions

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Shortest interval | 5 min | `automations.INTERVAL_MIN_MINUTES` | Written (#1201): a tight schedule burns the agent's quota | saving | `test_automations.py` | setting: warn below 5 min (P3) |
| Runs a day | 48, at most 288 | `automations.MAX_RUNS_PER_DAY_*` | The default has the same reason; the ceiling is one run every 5 minutes | saving; the claim, in one transaction | `test_automations.py` | keep the default, drop the ceiling (P3) |
| Runs at once | 1; 2 when overlapping is allowed, at most 3 | `automations.MAX_CONCURRENT_MAX` | "A small cap" (#1201); no number was reasoned. The session limit already bounds the host | saving; the claim | `test_automation_queue.py` | keep the default, drop the ceiling (P3) |
| Minutes a run may take | optional, 5 to 240 | `automations.MAX_RUN_MINUTES_*` | None found for the ceiling. No value already means no limit | saving; the sweep | `test_automation_blocks.py` covers a value, not the ceiling | drop the ceiling (P3) |
| Failures before it pauses | 3, at most 20 | `automations.PAUSE_AFTER_FAILURES_*` | The default has a reason (stop a broken loop); the ceiling has none | saving; settling a run | `test_automations.py` | keep the default, drop the ceiling (P3) |
| Mission steps at once | 2, at most 8 | `missions.STEP_CONCURRENCY*` | Written: a resource guard, never a security control (D-1581-4). Set only by an environment variable; a control in Settings was promised in #1581 and is still open | claiming a step | `test_mission_steps.py` | setting in the app, no ceiling (P3) |

Raising any of the automation values keeps needing fresh consent
([`invariants/automations.md`](invariants/automations.md)).

## Public links

People without an account use the host's money, disk and time here, so a default limit is justified.
What is missing is the host's choice.

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Length of a call | 15 min | `public_calls.MAX_CALL_S` | Safeguard (#2518): a call spends the operator's voice and AI | admission, and the call's deadline | `test_public_calls.py` | setting, per link (P4) |
| Calls a day | 60 min | `public_calls.DAY_BUDGET_S` | same | admission, from the stored calls | `test_public_calls.py` | setting, per link (P4) |
| Call starts an hour | 6 | `public_calls.STARTS_PER_HOUR` | same | admission | `test_public_calls.py` | setting, per link (P4) |
| File space | 100 MiB | `public_uploads.MAX_RETAINED_BYTES_PER_SHARE` | Safeguard (#2518): disk | reserving a slot, in its transaction | `test_public_uploads.py` | setting, per link (P4) |
| Uploads a link ever takes | 20 | `routes/public_api.MAX_UPLOADS_PER_SHARE` | None found for a lifetime count; the file space above already bounds the disk | reserving a slot | `test_share_api.py` | remove or setting (P4). Not in #2994's first table |

## Owned by other issues

HQ's own limits (#2494, #2872), connector recipients and folders (#2979, #2987), and the limits of an
HQ-moderated discussion (#2854), which the operator asked for.
