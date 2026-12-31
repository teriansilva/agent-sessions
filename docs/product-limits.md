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

First pass: 2026-12-30. The second pass (sessions, artifacts, repositories, sharing and memory) is in
the findings on #2994;
its limits get their rows here as they are worked through. The Library's counts are #3008.

## Rooms

The operator's decision on rooms (#2527, D4): "A room adds no limit of its own to what a session may
do." The counts on rooms (500), bots in a room (50), bots a message addresses (20) and paired instances in
a room (20) had no reason and are gone.

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Visitors in a room, all links together | 100 | `rooms.VISITORS_MAX` | Safeguard: people without an account fill the operator's room | a visitor's first message; half of it for readers' names | none by name | setting, per room (P4) |
| Bots one message from a public link addresses | 20 | `rooms.VISITOR_MENTIONS_MAX` | Safeguard: somebody without an account must not start every bot of a room at once | a visitor's message | `test_rooms.py` | setting, per room (P4) |
| A paired instance's access to a room | 30 days, at most 90 | `rooms_fed.MAX_EXPIRY_S` | Agent's call, marked reversible (#2594, P3-D2) | inviting and extending; the receiver checks it again (`room_remote.py`) | `test_rooms_federation.py` covers expiry, not the maximum | any date or no end; default stays (P2) |
| Bots a paired instance brings | 0, 1 or 3 | `store.ROOM_BOTS_MAX`, `rooms_fed.BOTS_CHOICES` | Named as a guard against flooding the owner (#2597), but that is already bounded by the 20 unfinished turns per bot the owner takes | the grant, both ends | `test_rooms_federation_bots.py` | any number (P2) |

## Connections and webhooks

The counts on webhooks (100), paired instances (64) and HQ's standing instructions (20) had no reason and
are gone.

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| Webhooks the BattleLab relay carries for one box (Home Free) | 100 | `webhook_relay.RELAYED_MAX`, `homefree/hooklink.REFS_MAX`; the relay's own quota | Safeguard: one relay for everybody, and a box registers its whole list again on every connection | the list the app sends; one past it works at its direct address and says why | `test_webhook_relay.py` | keep; the relay's operator sets it |
| Rooms one paired instance is in | 200 | `federation/store.ROOM_GRANTS_PER_PEER_MAX` | None found; the guest's build refuses a longer list | inviting | not checked | P5, with the paged list it needs |
| Accounts per agent | 5 | `agent_account_store.MAX_ACCOUNTS` | Written: it bounds how often accounts are checked; "the operator expects two or three" | adding an account | `test_agent_account_store.py` | decide in P5: space the checks out instead |

## Library

The counts on templates (200), shared variables (100), collections (100), variable records over all
projects (4,000) and variable identities ever used (32,000) had no reason and are gone (#3008). What
they stood in for was the cost of checking a whole file on every send: `parsed_file.py` now checks a
file once per content. Measured at ten times the old counts: a template send's reads and its usage
write take 112 ms at p95 (103 ms at the old counts before), the longest list 160 ms.

The counts on skills (128), specialists (100, and 12 skills on each), mission plans (200) and playbooks
(100 per source) are gone too. An unchanged item is checked once, a skill's row in the list has its
file sizes instead of its texts, and the pages draw cards while you scroll. At ten times the old
counts every list answers in under a second once each item has been read, and in up to 4 seconds the
first time after a start.

The counts on connectors (32), MCP servers (64, and 65 in a specialist's scope), website sign-ins (50),
open workflow setups (100) and a project's clusters (12, now only for the ones HQ makes by itself) are
gone as well. HQ's lists of them come in parts, so HQ reaches every one.

| Limit | Value | Where | Reason | Checked in / read by | Test | Verdict |
|---|---|---|---|---|---|---|
| MCP servers turned on in one project | 100 | `mcp_registry.PROJECT_SERVERS_MAX` | Technical: Claude Code takes them in one argument, and Linux refuses one over 128 KiB; no agent would start | creating a server, changing its projects or its switch | `test_any_number_connections.py` | keep |
| Clusters HQ makes by itself in a project | 12 | `session_clusters.MAX_AI_CLUSTERS_PER_PROJECT` | Its grouping should stay an overview; the operator's own don't count | the sweep's commit | `test_session_clusters.py` | keep |
| Size of the connector store | 32 MiB | `connectors/store.STORE_MAX_BYTES` | Safeguard: a damaged file is not read into memory whole; room for tens of thousands of connectors | every read and write | `test_any_number_connections.py` | keep |
| Variables bound to one project | 64 | `template_vars.PROJECT_VARIABLES_MAX` | Written: a playbook declares at most 32, with room for two | binding, and a playbook's apply | `test_secret_projects.py` | not decided; one item's contents |
| Skills on one session without a specialist | 8 | `session_skills.MAX`, `ask_store.CARD_SKILLS_MAX` | None found | starting a session, HQ's card | `test_session_skills.py` | not decided; a specialist takes any number |

## Automations and missions

The operator picks these for each automation: how often, how many runs a day, how many at once, how
many failures, how long. The old ceilings (every 5 minutes, 288, 3, 20 and 240 minutes) had no reason
beyond a day of 5-minute runs; they are now where the wizard says what a value costs
(`automations.WARN`). The defaults stay: 48 runs a day, one at a time, a pause after 3 failures. The
limit of 200 automations had no reason and is gone.

How many steps of one mission run at once is the operator's too, in **Settings → Resources** (2 by
default). The old maximum of 8 had no reason; the session limit bounds the host, because every step is
a session.

Raising how often, how many at once, how many a day or how many failures keeps needing fresh consent
([`invariants/automations.md`](invariants/automations.md)). The minutes a run may take never needed it.

The builder's palette listed at most 500 parts of each kind, so its search could not find the rest, and
the canvas kept the layout of at most 500 workflows. Neither had a reason, and both are gone (#3033):
every part is listed, and a layout is kept for every workflow that exists.

A Save of the canvas that got no answer can be finished by the same request for 30 days
(`automations_store.SAVES_KEEP_S`). After that its record is dropped except
for its id, so a late repeat is refused and can't bring back what was deleted since. What it saved stays.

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
