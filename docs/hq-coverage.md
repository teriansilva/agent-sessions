# HQ coverage ledger (#1558)

What an operator can do in BattleLab, and how HQ reaches each piece of it. The epic (#1558) is the
plan; this file is the record, checked by `tests/test_hq_coverage.py` against the code itself, not
against this text.

**Codes.**
- `have` — HQ can do it today.
- `#1554` / `#1443` / `#1786` / `#1932` / `#2163` / `#2527` / `#2603` — owned by that issue.
- `P1`–`P7` — this epic's phases.
- `never` — a recorded exclusion: credentials, prompts, widening permission or autonomy, approving
  a tap, plugin installs, outsiders driving agents, consent. A note like `off only` means
  narrowing is in that phase and widening is never.
- `device` — browser-local state.
- `screen` — what ONE browser shows (#2102): HQ's `show` tool asks the asking device to open a
  session, a mission, an artifact or a section, or to run a map command. No route is called and
  no platform state changes; the device's own outcome is never reported back.
- `n/a` — no operator meaning: diagnostics, HQ itself, the public visitor surface, uploads.
- `prefs` / `nested` — see the prefs map.

**What the test checks.** It fails on any route the app registers, any field `POST /api/prefs`
accepts (top-level keys read off the handler; nested keys of the split blocks read off their
validators), or any `/api/` / `/ws/` literal in `web/src` that this file does not map. It also
fails on an entry here that no longer exists. So a new capability can't skip the ledger.

## The ledger

**Codes.** `have` = HQ can do it today. `#1554` / `#1443` / `#1786` = owned there. `P1`–`P7` = this epic's phases. `R` = read tool, `W` = confirmable action. `device` = browser-local state, not platform state (HQ can't reach this browser's storage; it can offer an **Open** link instead). `screen` = what the asking browser shows, moved by HQ's `show` (#2102). `never` = recorded exclusion (reasons in the next section). `n/a` = no operator meaning.

#### Sessions (sidebar, row menu, pane)
| Capability | Route(s) | HQ |
|---|---|---|
| Find sessions by topic | `pulse_chat` find | have (`find_sessions`) |
| List / filter sessions (project, agent, mission, archived, search, paging) | GET /api/sessions | P1 R (`list_sessions` with the same filters; archived included) |
| One session's state, summary, screen, pending decision | GET /api/sessions/{sid}, scrollback | have (`session_status`) |
| Session brief / recap; older scrollback (history) | GET /api/sessions/{sid}, GET …/history | P1 R |
| Review now (AI summary) | POST /api/sessions/{sid}/review | P1 W (external: AI endpoint) |
| Subagents (#2325): a main session's subagents; the ones that need you; archive with its subagents; nest a session under another / make it main (#2719) | GET …/children, GET …/attention, POST …/archive-with-subagents, POST …/parent | P1 R/W |
| Exclude / include in AI review | POST …/review-exclude | P1 W |
| Exclude / include in orchestration | POST …/orchestrator-exclude | P1 W |
| Favourite / unfavourite | POST …/favorite, …/unfavorite | P1 W |
| Rename | POST …/rename | P1 W |
| Tag / clear tag | POST …/tag | P1 W |
| Colour (API-only today) | POST …/color | P1 W |
| Move to project / unassign | PATCH …/metadata | P1 W |
| Session clusters (#1997): list; create, rename, keep / let HQ rename, merge, dissolve; move a session to a cluster / back to HQ's choice; re-cluster now | GET/POST /api/clusters, PATCH/DELETE /api/clusters/{id}, POST …/merge, PUT /api/sessions/{sid}/cluster, POST /api/clusters/recluster | P2 R/W (HQ's tools and cards land with #1997 P5) |
| Archive / unarchive | POST …/archive, …/unarchive | P1 W |
| Archive sessions older than N | POST /api/sessions/archive-older | P1 W (partly done when `skipped`) |
| Close an API session (stop worker); discard a pending start | POST /api/structured/sessions/{key}/stop | P1 W |
| Start a pending API session | POST /api/structured/sessions/{key}/start | P7 W (starts agents; a skip-permissions launch is *widens*: A1c-widens, #2397) |
| Adopt into / detach from a mission | POST /api/missions/{id}/adopt, …/detach | P5 W |
| Hand off to another agent (prepare preview, edit seed, archive source) | POST /api/handoff/prepare, POST /api/handoff | P7 W (starts agents; seed shown verbatim on the card) |
| Draft: read / save / clear | GET/PUT …/draft | P7 R/W |
| Type into a terminal session (text) | WS input | have (`send_nudge`, sent on HQ's authority, sessions no mission holds, #1960) → P7 widens to keys (Esc, arrows, Tab, Return) |
| API session: send a message, send now, withdraw a queued message, interrupt | POST /api/structured/sessions/{key}/turns, …/send-now, …/withdraw, …/interrupt | message: have (`send_nudge`, one guarded structured turn, sessions no mission holds, #1960); into a session HQ drives: have (`session.send`, *starts*, *external* when it skips permission prompts, #2397); interrupt, withdraw HQ's queued message: have (`session.interrupt`, `session.withdraw`, *starts*, #2397); send now: P7 W (no admission seam, #2397) |
| API session: who drives it (HQ, you, a mission); hand it back to HQ; HQ takes it over | GET /api/structured/sessions/{key} `driver`, POST /api/sessions/{key}/driver, POST …/driver/adopt | have (`list_sessions.driver`, `session_status`; `session.adopt`, *starts*, #2397); hand back: **never** (the Commander's own, refused in-process) |
| API session: read the turns and replies, wait for a turn | GET /api/structured/sessions/{key}, …/events?wait= | have (`session_turns`, `wait_session`, untrusted: they taint, #2397) |
| API session: tell the people it is shared with how far the operator has read (#2866); the same for a session a peer shares with this instance | POST /api/structured/sessions/{key}/seen, POST /api/federation/remote/{peer_id}/{grant_id}/seen | **never** (a person has read it; a model never says so) |
| API session: answer the agent's question / reply async / skip question | POST …/decisions (answer / cancel / reject) | P7 W |
| API session: approve / reject a tool request | POST …/decisions | **never** (permission prompts are operator-only, `permission-prompts.md`) |
| API session: approve always (standing grant) | POST …/decisions (always + grant) | **never** (grants permission) |
| API session: skip permissions | POST …/skip-permissions | **never** (grants permission) |
| API session: what it runs on and may switch to; switch its account or model + effort (#2588) | GET /api/structured/sessions/{key}/switch, POST …/switch | read: P7 R; switch: **never** (moves a session to another login, which bills it; the operator's own) |
| Chat-runtime session: send / retry | POST /api/chat/{sid}/messages, …/retry | P7 W |
| Chat-runtime: approve or reject a proposed file edit | POST /api/chat/…/proposals/{p}/decide | P7 W (diff on the card) |
| Take over a session from another tab; repaint; scroll; copy; text size −/+ | WS / client | device |
| Open in map / full screen, focus, minimise, arrange, close a window, close all | client | have (`show`, `screen`: a closed directive to the asking device only, applied once; #2102) |
| Window cap, cluster layout, group-by | client | device (HQ answers carry Open / Open in map links) |
| Compose box state, sent-message history, dictation, always-send-now | localStorage | device |
| Rooms (#2527 P1): list, open, page messages; create, rename, archive, delete; post a message; add, change, remove a bot; send a refused message again; check an uncertain one | GET/POST /api/rooms, GET/PATCH/DELETE /api/rooms/{id}, GET/POST …/messages, POST …/bots, PATCH/DELETE …/bots/{mid}, POST …/dispatches/{did}/send-again, …/check | → #2527 (HQ joins a room as a member in P2; until then a room is the operator's own surface) |
| Rooms with a paired instance (#2594), the host's side: the paired instances a room can invite; end one's access | GET /api/rooms/{id}/peers, POST …/peers/{grant_id}/end | P6 R/W (ending narrows) |
| Rooms with a paired instance (#2594), the host's side: invite a paired instance's operator into a room | POST /api/rooms/{id}/peers | **never** (decides what another instance may read of a room and lets it address the room's bots) |
| Rooms with a paired instance (#2594), the guest's side: the rooms peers invite this instance into; what became of one's own message (a state, no text); leave one | GET /api/federation/remote-rooms, GET …/messages/{client_key}, POST …/leave | P6 R/W (leaving narrows) |
| Rooms with a paired instance (#2594), the guest's side: read a room's messages; post one | GET …/events, GET …/history, POST …/messages | **never** (a room's messages are people writing to people, never model input, like notes; a model never speaks in another instance's room) |
| A paired instance's own bots (#2597), the guest's side: one's bots in a peer's room and what became of the messages handed to them (states, no text); take one out | GET /api/federation/remote-rooms/{peer_id}/{room_id}/bots, DELETE …/bots/{bot_id} | P6 R/W (taking one out narrows) |
| A paired instance's own bots (#2597), the guest's side: add one's bot to a peer's room; change who may start its turns | POST …/bots, PATCH …/bots/{bot_id} | **never** (creates a session that takes turns from another instance's people, or widens who may start them) |
| A paired instance's own bots (#2597), the host's side: how many bots a paired instance may bring | PATCH /api/rooms/{id}/peers/{grant_id}/bots | **never** (decides what another instance may do in a room, like the invite) |

#### New session and projects
| Capability | Route(s) | HQ |
|---|---|---|
| Start a session (agent, project, brief, bypass) | WS new=1 / POST /api/structured/sessions / POST /api/chat/new | have (`propose_session`, with Library skills by `skill_indexes`, #2849); P7 adds model/effort and API/chat agents |
| Start a session from a specialist (its version, model and Library skills) (#1910) | WS new=1 `specialist`, `specialist_version` | have (`propose_session` `specialist_index`, pinned version; HQ's web research) |
| List agents and whether they can start | GET /api/engines | have (`list_agents`) + #1554 |
| List models for an API agent | GET /api/structured/clients/{engine}/models | P7 R |
| Choose or create a folder | GET /api/fs/dirs, POST /api/fs/mkdir | P1 W (folder picked **on the card**; the model never sees a path) |
| List projects (incl. archived, counts) | GET /api/projects | have (`list_projects`) → P1 adds archived + counts |
| Create a project (name, colour, folder, defaults) | POST /api/projects | P1 W (folder on the card) |
| Rename / colour a project | PATCH /api/projects/{pid} | P1 W |
| Project launch defaults (agent, model, effort) | PATCH /api/projects/{pid} `launch_defaults` | P2 W |
| Project launch default **bypass on** | PATCH … `launch_defaults.bypass=true` | **never** (widens permission); turning it off is P2 W |
| What HQ sends here (#2728): a project's own description and the topics learned from the Commander's routing answers; forget one | PATCH /api/projects/{pid} `handles`, `forget_learned` | read: have (`list_projects.handles`, `route_options`); write: **never** (what routes work to a project is the Commander's own, refused in-process; HQ asks with `ask_where` in plain words and only the Commander's own written answer, matched by the server, writes a learned topic) |
| Adopt / release a folder; set default folder | PATCH … `folders`, `default_folder` | P1 W (folder on the card) |
| Default project for new sessions | POST /api/prefs `default_project_id` | P1 W |
| Archive / unarchive a project (+ members), retry failed members | POST /api/projects/{pid}/archive, …/unarchive | P1 W (partly done) |
| Delete a project | DELETE /api/projects/{pid} | P1 W (destructive) |
| Auto-sort now | POST /api/projects/auto-sort | P1 W (external: AI endpoint) |
| Folder discovery: roots, exclusions, visibility mode, hide/show folder, folder display names | POST /api/prefs `project_roots`, `folder_exclusions`, `projects_mode`, `projects_hidden`/`included`, `project_names` | P2 W (folders on the card) |
| Discovered folders | GET /api/folders | P1 R (names only, no paths) |

#### Missions
| Capability | Route(s) | HQ |
|---|---|---|
| List / search / filter missions; one mission's status | GET /api/missions, GET /api/missions/{id} | have |
| Mission objectives, context (folder, git, roster), "now" strip, live screen of a held session, older events | GET …/objectives, …/context, …/now, …/screen/{key}, ?events_before_seq | P5 R |
| Create a mission and dispatch its plan | POST /api/missions, POST …/dispatch | #1443 P3 |
| Begin / mark done / start again / reopen / not yet / mark failed | POST …/state | P5 W |
| Abandon | POST …/state → abandoned | P5 W (destructive) |
| Archive (stops agents) / unarchive (record only, or restart agents) | POST …/archive, …/unarchive | P5 W (destructive / starts agents) |
| Plan again; plan manually; change plan project / engine / brief | POST …/plan, PATCH …/plan | P5 W |
| Objectives: add, rename, waive, reorder, remove, overrule the judge, edit / reset / clear direction, preview a direction | PATCH …/objectives, POST /api/mission-directions/preview | P5 W/R |
| Stand down an objective's nudges | POST …/objectives/{key}/stand-down | P5 W |
| Procedures (#1777): list the project's procedures by index, apply one or a mission-local one (in a project chosen by index, after earlier objectives); read a plan revision with its derived step and objective states | GET …/procedures, GET …/procedures/projects, GET …/procedures/{index}/inputs, POST …/procedure, GET …/plan/revisions/{latest\|n} | P5 W/R |
| Create a DRAFT mission from a project (by index) and an instruction, applying the project's deployed procedure (by index, `list_procedures`) on the same card (#1950); nothing runs until Begin | POST /api/missions, POST …/procedure | have (`propose_mission`, a `mission` card running both routes as the operator; the route resolves the folder, HQ never sends a path or an input; HQ continues once after the tap; **never** approve, Begin or launch) |
| Team (#1950): read the team with its re-derived verdicts, the per-step candidate and model lists; assemble, assign, override a step's model, clear it | GET …/plan/team, GET …/plan/team/choices, POST …/plan/ops | have (`read_plan`, `read_pool`; `assemble`, `assign`, `set_override`, `clear_override` as cards) |
| Plan approval (#1951): read the card (pins, re-check, consent); approve a plan revision; give standing consent; revoke either | GET …/plan/approval, POST …/plan/approve, POST …/plan/consent, POST …/plan/approval/revoke, POST …/plan/consent/revoke | read and revoke P6 R/W (revoking narrows); **never** for approve and consent (the Commander's own tap, D3: HQ may stage, never decide) |
| Steps (#1581): read each step's runs and whether it can start; start an agent step in its own API session; stop a step's session | GET …/steps, GET …/steps/{step}/values (what a round got and handed over, #3054), POST …/steps/{step}/start, POST …/steps/{step}/stop, POST …/steps/{step}/hold, POST …/budget, POST …/steps/pause, …/steps/continue, …/steps/stop-all | read, stop, pause and stop-all P6 R/W (they narrow); **never** for start, continue (the operator's tap; HQ launches steps only under an approval in force, through the runner, #1951 slice B), the per-step hold (clearing one lets HQ start the step) or the budget (raising a cap widens) |
| Relay words to a held session; edit an AI-drafted direction and send | POST …/relay | have W (`propose_relay`, `mission.relay`, #2391; editing a drafted direction: P5) |
| Spawn a sub-agent beside a held session | POST …/spawn | P5 W (starts agents) |
| Answer menus automatically (auto-choose) | PATCH …/autonomy | **never** for on (widens autonomy); off is P5 W |
| Send a message to the mission / retry / dismiss an ambiguous turn | POST …/message/stream, …/turns/{t}/ack | P5 W |
| Answer the mission's question (option / free text) | POST …/answer | P5 W |
| Archive finished missions older than N days (preview, then archive) | GET/POST /api/missions/archive-older | P5 R/W (destructive) |
| The mission debrief (#1740 P2): read a finished mission's summary and its facts from the records; regenerate the summary | GET …/debrief, POST …/debrief | P5 R/W (external: AI endpoint) |
| The mission shelf (#1740): read what a mission produced; set a verdict and note on one item; open a file item's bytes | GET …/shelf, PATCH …/shelf/{item}, GET …/shelf/{item}/diff, GET …/shelf/{item}/raw | P5 R/W (the bytes are n/a: HQ never moves files) |

#### Decisions, Needs you, notifications, Recent work, dashboard
| Capability | Route(s) | HQ |
|---|---|---|
| Needs-you list and one item's details | GET /api/pulse/needs-you, …/{sid}/details | have (`needs_you`, #2137; on a call `offer_decisions` puts a decision to the Commander, who answers it aloud); details P2 R |
| Approve a staged decision (also with edited text) / choose an option | POST /api/pulse/actions/{id}/approve, …/choose | **never** (a tap HQ proposes to approve another tap removes the tap; HQ points to that card) |
| Reject / dismiss a staged decision | POST /api/pulse/actions/{id}/reject | P2 W |
| Dismiss a session from Needs you | POST /api/pulse/needs-you/{sid}/dismiss | P2 W |
| Answer an agent's HQ report with one of its options (#1882) | POST /api/needs-you/{sid}/report/answer | **never** (the tap is the approval; HQ reads the report with `session_report` and points to the card) |
| Dismiss an agent's HQ report (#1882) | POST /api/needs-you/{sid}/report/dismiss | P2 W |
| Evidence behind a decision (screen / transcript / recap) | GET /api/pulse/evidence/{sid} | P2 R |
| Notifications: list, mark read (all or some), dismiss one / all, clear settled | GET/POST /api/pulse/notifications/* | have to list (`notifications`, #2137); P2 W the rest |
| Recent work recap (read, refresh) | GET/POST /api/pulse/recap | P2 R/W |
| Pulse overview cards; orchestrator health | GET /api/pulse, GET /api/pulse/orchestrator | P2 R |
| Run one orchestrator pass now | POST /api/pulse/orchestrate | P2 W (it acts only within the configured autonomy) |
| Dashboard tiles (running, recent, missions, quota) | GET /api/dashboard/sessions, /api/missions, /api/agents/usage | P2 R / #1554 |
| Refresh usage now | POST /api/agents/usage/refresh | P2 W (external: agent CLIs) |
| Push: list devices, remove a device | GET /api/pulse/push/key, POST …/unsubscribe | P2 R/W |
| Push: enable on this device | browser permission + POST …/subscribe | device |
| AI activity (running AI tasks) | GET /api/ai/activity | P2 R |

#### Settings
| Capability | Route(s) | HQ |
|---|---|---|
| Read the allowlisted settings view | prefs getters | #1554 |
| Session defaults: compose default, list order | POST /api/prefs | P2 W |
| Theme, accent, terminal scheme / font / size, API look | POST /api/prefs (+ localStorage) | P2 W (server value; another device's stored choice wins there, as today) |
| Motion, link-open mode | localStorage | device |
| Brand (white-label edition, #2551 W2): name, logo kit, accent, links, link preview, wording; import and export | GET/PUT /api/brand, POST /api/brand/preview, GET /api/brand/beneath/{role}, GET /api/brand/export, POST /api/brand/import, GET /api/brand/services, GET/PUT /api/brand/edition (#2858) | **never** writes (the instance's public identity and its AGPL source link stay the operator's own act); reads n/a |
| HQ contact | POST /api/prefs `hq_contact` | P2 W |
| HQ's contacts (white-label edition, #2634 W3): the Generals package, the brand's own contacts and their personalities, order | GET /api/hq/contacts(/editor), POST/PATCH/DELETE /api/hq/contacts(/{id}), POST /api/hq/contacts/order, PUT /api/hq/contacts/generals | **never** writes (who HQ is and what it says about itself stays the operator's act); reads n/a |
| Sessions can report to HQ (#1882) | POST /api/prefs `hq_reports` | P2 W off only (turning it on gives new launches a capability: never) |
| HQ's Authority (#2390): presets, Ask / Act per class | GET/PUT /api/hq/authority | **never** (locked: HQ never changes its own authority, in either direction) |
| What HQ did on its own (#2390) | GET /api/hq/acts | have (`list_acts`) |
| HQ's backstops (#2740): Stop and Resume, the runaway pause's limits, the Ask me before list | GET/PUT /api/hq/safeguards, POST /api/hq/stop, /api/hq/resume | **never** (locked: HQ never changes its own backstops, stops or resumes itself; every write refuses in-process calls); reads n/a |
| HQ on its own (#2726): the switch, the optional stricter row and digest; standing instructions | GET/PUT /api/hq/initiative, POST /api/hq/initiative/pause, POST /api/hq/instructions, PUT/DELETE /api/hq/instructions/{iid} | **never** (locked: HQ never writes what it may do on its own; every write refuses in-process calls); reads n/a |
| HQ looks for ways to help (#2738): the switch, settle time, quiet-period look, turn limit | GET/PUT /api/hq/proactive | **never** (locked: HQ never turns on or tunes its own proactive mode; the write refuses in-process calls); reads n/a |
| Websites (#2909): the switch, and the browser's download; the websites HQ may sign in to | GET/PUT /api/hq/websites, GET/POST /api/hq/websites/logins, PUT/DELETE /api/hq/websites/logins/{sid} | **never** (locked: HQ never switches on opening websites and never writes a saved website; each write refuses in-process calls); reads n/a |
| HQ's own suggestions on home (#2850) | GET /api/hq/suggestions | have (`suggest`, offered only on a turn HQ started to look for ways to help; none from a conversation about mail) |
| Follow-ups HQ left itself (#2792): the list, the Commander's Cancel | GET /api/hq/followups, DELETE /api/hq/followups/{fid} | have (`followup_add`, `followup_update`, `followup_close`, `followup_list`, offered only while HQ on its own is on; the route's Cancel is the Commander's and refuses in-process calls) |
| Question routing (#2028): on/off, model, thinking | POST /api/prefs `hq_route` | P2 W (the model from the endpoint's own list, as `ai_review.model`) |
| Typed HQ turns, mission conversations (#2040) and the second model: model, thinking | POST /api/prefs `hq_models` | P2 W (the model from the endpoint's own list, as `ai_review.model`; no new authority) |
| AI endpoint provider, URL and key; the egress acknowledgement; remove key; test | POST /api/prefs `ai_review`, POST /api/ai-review/endpoint/test | **never** (decides where HQ's own requests go, and who receives session content; `ai-key-origin.md`, `ai-providers.md`) |
| Connectors (#1750): list them and their state | GET /api/connectors | have (`list_connectors` reads the enabled ones; the store, not this route) |
| Connectors: add, set origin and token, test, enable or disable read, remove | POST/PATCH/DELETE /api/connectors/instances* | **never** (a connector token is a credential, and its origin decides where HQ's requests go; #1746 out of scope) |
| Connectors: sign a Matrix bot in with its password (#3016) | POST /api/connectors/instances/{iid}/sign-in | **never** (a credential, and which server gets it; the route refuses in-process calls) |
| Connectors: a mailbox's folders (#2869) | GET, PUT …/folders | **never** (which mail HQ may read is the Commander's consent; the PUT refuses in-process calls) |
| File into the connected Nextcloud: upload, make a folder, move or rename, save over, delete (#2875) | none (`connector_http._write_once`) | have (`propose_storage`; an upload or move never overwrites, one line with Undo; saving over and deleting are *destructive*, one file each, bound to the version HQ saw, no Undo) |
| Open an issue or a pull request; comment on, edit, close, reopen or label one; merge a pull request, on the connected Forgejo or GitHub (#2998) | none (`connector_http._forge_write`) | have (`propose_forge`; *external*, a merge *destructive* and only at the commit HQ read; as the connector's own account; never repeated; not on a turn HQ started itself; one line with Undo, except for a comment and a merge) |
| Read every calendar and address book of the connected account (#3039); add, change or cancel an appointment; add or change a contact (#2881) | none (`connector_http`) | have (`calendar_events`, `connector_search`, `connector_read`, `propose_calendar`; no guests, no delete; one line with Undo) |
| Read mail in every folder of the connected mailbox (#3039), and hand an attachment to a session (#2869) | none (the store) | have (`connector_list`, `connector_search`, `connector_read`, `connector_take_file`; read-only; after it, a turn HQ started itself runs only `hq_mail_limit`'s list) |
| Open, read and use a public website, and keep a document from it (#2909) | none (a contained browser, `hq_browser`) | have (`web_open`, `web_act`, `web_save`; offered only while the Commander's switch *Websites* is on; signs in to the websites the Commander saved with `web_site`, `web_fill_login`, in his own turns only; after a website, a turn HQ started itself runs only `hq_mail_limit`'s list) |
| Connectors: a messenger's saved recipients and its send switch (#1832) | GET …/recipients/candidates, PUT …/recipients, POST …/capabilities `{send}` | **never** (the switch, and whom automations and notifications may write to, are the Commander's) |
| Connectors: a messenger's notify route, and its recent deliveries (#1841) | POST …/notify, GET …/deliveries | **never** to set it (where notifications go is the Commander's consent); P2 to read the deliveries |
| Send a message through a messenger connector (#1833) | the proposal decide route, `{decision: "send"}` | have (`propose_message`, to anyone the account reaches, #2494; the Authority block decides whether it asks first) |
| Change or withdraw a card HQ proposed in this conversation (#2120) | the proposal decide route, `{decision: "dismiss"}` | have (`replaces` on a propose tool closes the card it corrects; `withdraw_card` dismisses one as the turn's operator; nothing of either card runs) |
| HQ's subagents (#2398): spawn API sessions for a task, steer, wait, collect, stop or close them; queued at the session limit | the session card's start, `session.send` / `session.interrupt` / `session.close`; the group panel GET /api/ask/conversations/{cid}/subagents; Cancel POST …/subagents/{turn_id}/{handle}/cancel | have (`spawn`, `steer`, `wait`, `collect`, `stop`; each effect its card's class under the Authority setting; Cancel: the Commander's own, refused in-process) |
| What HQ drives from this conversation (#2737): every API session it handed work to, across earlier questions, with state, turn minutes and the current job's report state | the driver store, the session snapshot, the reports store (server facts only) | have (`my_work`, trusted; `wait` carries the same facts) |
| AI model (Auto or specific), thinking level, request timeout; list models; the provider table | POST /api/prefs `ai_review.model`, `ai_review.model_mode`, `ai_review.thinking`, GET /api/ai-review/models, GET /api/ai-review/providers | P2 W/R (model from the server's own list only) |
| Session review: enable, interval, depth, notify, rename sessions | POST /api/prefs `ai_review.enabled`, `session_review` | P2 W |
| Auto-sort settings | POST /api/prefs `auto_sort` | P2 W |
| Session clusters: on/off, the agent tool, the re-cluster interval (#1997) | POST /api/prefs `clusters` | P2 W, both directions (none widens autonomy or bypass: the agent tool reads its own group and posts notes, it cannot act on a session) |
| Orchestrator (session assistance / mission orchestration): interval, notify, stale hours, proposal lifetime | PATCH /api/automation/{scope} (revision-checked; Settings › HQ › Autonomy and the mission thread's *turn off AI-written directions*) | P2 W |
| Orchestrator thresholds (`confidence_min`, `ai_direction_confidence_min`, `judge_confidence_min`), `max_actions_per_pass` | PATCH /api/automation/{scope} | P2 W to raise a threshold or lower the cap only; the other direction widens autonomy and is **never** |
| Orchestrator **on**, autonomy **up**, AI directions auto-send **on**, allowed verbs widened | PATCH /api/automation/{scope} | **never** (widens autonomy); turning any of them **down or off** is P2 W |
| Orchestrator nudge text; orchestrator prompt | PATCH /api/automation/{scope} `nudge_template`; PATCH /api/prompts/{id} | **never** (text automation types into sessions; prompt text) |
| Pulse: the recent window (how far back needs-you, the recap and HQ look) | POST /api/prefs `pulse` | P2 W |
| Forge connection: URL, owner, token; clear token | POST /api/prefs `forge` | **never** (credential) |
| Prompts: read the catalog | GET /api/prompts | P2 R |
| Prompts: edit / reset | PATCH /api/prompts/{id} | **never** (the guarded `ask_orchestrator` prompt is HQ's own fence; others shape every model call) |
| Agents: roster, one agent's manifest, installation evidence | GET /api/engines, /api/engines/{id}, /api/plugins | #1554 + P6 R |
| Agent budgets: token limit, manual used, alert threshold, notify | PATCH /api/agents/budgets | P2 W |
| Agent operator models (add / remove a model id) | POST /api/prefs `agent_defaults.models` | P2 W |
| Agent session defaults (model, effort) | POST /api/prefs `agent_defaults.session_defaults` | P2 W |
| Model grades per agent (#1693): which grade each model is | POST /api/prefs `model_grades` | P2 W |
| Specialist pool limit (#1693): instances at once | POST /api/prefs `pool_max_instances` | P2 W |
| Specialist pool: slots reserved for automations (#2422) | POST /api/prefs `pool_reserved_automations` | P2 W |
| Default agent for new sessions | POST /api/prefs `agent_defaults.default_engine` | P2 W |
| Permission-bypass default **on** | POST /api/prefs `agent_defaults.bypass=true` | **never** (widens permission); off is P2 W |
| Chat-agent endpoint URL / key / model / tools | PATCH /api/agents/{engine}/endpoint | **never** (credential + where requests go) |
| Plugins: catalog refresh, auto-check daily | POST /api/plugins/feed/refresh, PATCH /api/agents/catalog/preferences | P6 W |
| Plugins: review + install, verify, sign in, endpoint candidate | POST /api/plugins/review, …/install, …/verify, …/signin, WS signin | **never** (runs fetched code; sign-in is an interactive vendor login) |
| Plugins: enable (activate), disable, remove, reload roster, recover, cancel operation | POST /api/plugins/activate, …/disable, …/remove, …/reload, …/recover, …/operations/{id}/cancel | P6 W (remove is destructive) |
| 2FA enroll / confirm / disable / recovery codes; password; sign out; device link | /api/2fa/*, /api/password, /change-password, /logout, /link/* | **never** (credentials and identity) |
| Artifacts (#1932): find by provenance and get the link | GET /api/artifacts, GET /api/artifacts/{id} | have (`artifacts_find`) |
| Artifacts: share publicly / revoke (the operator's act in the artifact's page) | POST, DELETE /api/artifacts/{id}/share | **never** (public exposure) |
| Artifacts: the global switch; activation per session, project, mission; delete | GET/PUT /api/artifacts/settings, GET/PUT /api/artifacts/activation, DELETE /api/artifacts/{id} | **never** (activation widens what agents may publish; delete is the operator's own act) |
| Artifact repositories (#2347 P1): list, read one, its items; create, rename / describe | GET /api/repos, GET/PATCH /api/repos/{id}, GET /api/repos/{id}/items, POST /api/repos | P4 R/W |
| Artifact repositories shared with peers (#2347 P2): who has access to a repository hosted here, and to all of them; end one peer's access | GET /api/federation/repos/{repo_id}/access, GET /api/federation/repo-access, POST /api/federation/repo-access/{grant_id}/revoke | P6 R/W (ending access narrows) |
| Artifact repositories shared with peers (#2347 P2): give a paired instance read or contribute access to a repository (P3: contribute); change how long it lasts or its level | POST /api/federation/repos/{repo_id}/access, PATCH /api/federation/repo-access/{grant_id} | **never** (decides which files another instance may copy or add, and for how long; a copy outlives the access) |
| Artifact repositories peers give this instance (#2347 P2): the list; one repository and its items; one item as its deep link shows it (#2709); open an item (a verified copy into this instance's artifacts) | GET /api/federation/remote-repos, GET …/remote-repos/{peer_id}/{repo_id}, GET …/remote-repos/{peer_id}/{repo_id}/items/{item_id}, POST …/remote-repos/{peer_id}/{repo_id}/items/{item_id}/open | P6 R for the reads; **never** for open (it downloads another operator's files into this instance's store) |
| Add to a repository a peer gives `contribute` access (#2347 P3): offer one of this instance's artifacts as a new item or a new revision; the list of offers and what became of each | POST …/remote-repos/{peer_id}/{repo_id}/offers, GET …/remote-repos/{peer_id}/{repo_id}/offers | P6 R for the list; **never** for the offer (it sends this instance's files to another operator) |
| Artifact repositories: add an artifact as an item or a revision; remove an item; delete a repository | POST /api/repos/{id}/items, DELETE /api/repos/{id}/items/{item}, DELETE /api/repos/{id} | **never** (adding chooses what a repository holds, which paired instances read once it is shared (P2); removing and deleting are the operator's own destructive acts) |
| Public shares: list; revoke one; revoke all | GET /api/shares, DELETE /api/shares/{id}, POST …/revoke-all | P6 R/W |
| Public shares: create (view only) | POST /api/shares mode=view | P6 W (external: public exposure; password and expiry typed on the card) |
| Public shares: create "can send messages" | POST /api/shares mode=send | **never** (lets outsiders drive an agent) |
| A room's public link (#2527 P5): create, either mode | POST /api/shares room_id=… | view: as a session link's; send: **never** (lets outsiders start turns of the operator's bots) |
| Share guardrails (#2518): a send link's or a peer grant's agent-only instructions (edit) | PATCH /api/shares/{share_id}, PATCH /api/federation/grants/{grant_id} `guardrails` | **never** (they tell the agent what outsiders may have it do, and can widen it; a model never writes another session's instructions) |
| Reply links (#1956): create; list; revoke; revoke all | POST /api/reply-shares; GET /api/reply-shares, DELETE /api/reply-shares/{id}, POST …/revoke-all | **never** to create (publishes to anyone with the link); P6 to list and revoke |
| Updates: version, settings, check; auto-update, channel | GET /api/version, /api/update/*, POST /api/update/settings | P6 R/W |
| Update now / reinstall (restarts the service) | POST /api/update/apply, GET /api/update/progress | P6 W (external; the card says the conversation reconnects) |
| Usage analytics consent | POST /api/prefs `analytics_consent` | **never** (consent is the operator's own act) |
| Host and resources (read); resource limits (edit) | GET /api/system, /api/system/resources; POST /api/system/resources | P6 R/W |
| The session limit: the count and what runs (#1819) | GET /api/sessions/capacity | P6 R |
| Maintenance: scrollback size and clear; prune (preview, prune, schedule); compact (measure, compact) | GET/POST /api/scrollback*, /api/maintenance/prune, /api/maintenance/prune/schedule, /api/maintenance/compact | P6 R/W (destructive) |
| Peers (#1246): this instance's id, paired instances and whether each is connected; revoke a peer | GET /api/federation, POST /api/federation/peers/{peer_id}/revoke | P6 R/W (revoking narrows) |
| Peers (#1246): make or withdraw an invite, accept one, confirm or deny the short code, rename a peer | POST /api/federation/invites, DELETE …/invites/{invite_id}, POST /api/federation/pairings, POST …/pairings/{pairing_id}/confirm, …/deny, PATCH /api/federation/peers/{peer_id} | **never** (pairing decides which other instance this one trusts; the confirmation is the Commander's own comparison of two screens) |
| Sessions shared with a peer (#2054): the grants of this instance (list); end one | GET /api/federation/grants, POST /api/federation/grants/{grant_id}/revoke | P6 R/W (revoking narrows) |
| Sessions shared with a peer (#2054, #2056, #2057): share an API session with a paired instance (view, suggest or send), or a terminal session's screen (view only); change a grant's expiry or level | POST /api/federation/grants, PATCH /api/federation/grants/{grant_id} | **never** (decides what another instance may read of a session, whether it may propose or send messages to its agent, and for how long) |
| Sessions a peer shares with this instance (#2054): the list; read one (snapshot, events, older turns) | GET /api/federation/remote, GET …/remote/{peer_id}/{grant_id}/snapshot, …/events, …/history | P6 R |
| A terminal session a peer shares with this instance (#2056): its current screen as a redacted text frame (view only; nothing is typed into or resized on the owner's terminal) | GET /api/federation/remote/{peer_id}/{grant_id}/frame | P6 R |
| What a peer suggests for a session (#2057): the list with its text; approve one (also with edited text) | GET /api/federation/suggestions, POST /api/federation/suggestions/{suggestion_id}/approve | **never** (approve is a tap that approves another party's proposal; the list returns unapproved text another party wrote, so it is in no model-facing read tool, generic ones included) |
| What a peer suggests for a session (#2057): reject one | POST /api/federation/suggestions/{suggestion_id}/reject | P6 W (it narrows; the card names the peer and the session, never the suggested text) |
| Writing to a session a peer shares with this instance (#2057): suggest a message, send one, read the states of one's own suggestions, withdraw one | POST /api/federation/remote/{peer_id}/{grant_id}/suggest, …/turns, GET …/suggestions, POST …/suggestions/{suggestion_id}/withdraw | **never** for suggest and send (a model must not send to another instance's agent); the states read and the withdraw are P6 R/W (ids and states, no text; withdrawing narrows) |
| Files and Send now on a session a peer shares with this instance (#2518): upload a file for the next message (begin, a slice, finish, take back); push one's own queued message into the running turn | POST /api/federation/remote/{peer_id}/{grant_id}/uploads, POST …/uploads/{upload_id}, POST …/uploads/{upload_id}/end, POST …/uploads/{upload_id}/cancel, POST …/send-now | **never** (a model must not send to another instance's agent: a file is part of a message, and Send now pushes one) |
| What became of one message this instance submitted to a session a peer shares (#2061): by its retry key, the stored delivery state, the suggestion's state, or unknown | GET /api/federation/remote/{peer_id}/{grant_id}/operations/{client_key} | P6 R (a state and no text; unknown is never reported as "did not arrive") |
| Working together, the owner's side (#2059): what peers ask for, with their note (list); the notes of a share (read, add, edit, delete, mark read) | GET /api/federation/access-requests, GET /api/federation/grants/{grant_id}/notes, POST …/notes, PATCH and DELETE …/notes/{note_id}, POST …/notes/read | **never** (a request's note and a share's notes are text another operator wrote, and a note is a message between two people: no note is ever model input, so none is in any model-facing read tool, generic ones included, and no model writes one. **Granting on request is not a route at all**: it is the grant change above, which is already `never`) |
| Working together, the owner's side (#2059): decline an access request; hide a note from the peer | POST /api/federation/access-requests/{request_id}/decline, POST /api/federation/grants/{grant_id}/notes/{note_id}/hide | P6 W (both narrow; the card names the peer and the session, never the request's note or the note's text) |
| Working together, the receiving side (#2059): ask the owner for more access; answer a pending question or tool permission of a shared session; read and write the notes of a share | POST /api/federation/remote/{peer_id}/{grant_id}/access, POST …/decisions, GET and POST …/notes, PATCH and DELETE …/notes/{note_id}, POST …/notes/read | **never** (a model must not answer a decision on another instance's agent, ask another operator for authority, or read or write a note) |
| Working together, the receiving side (#2059): whether an access request was answered | GET /api/federation/remote/{peer_id}/{grant_id}/access | P6 R (a level and a state; presence, `watching` and `owner_present`, rides on the grants list and the snapshot read above) |
| Working together, the receiving side (#2062): take one's own pending access request back | POST /api/federation/remote/{peer_id}/{grant_id}/access/withdraw | P6 W (it narrows: a request is a record, and withdrawing it changes no grant) |
| Leaving a share (#2201): give up ONE session a peer shares with this instance, of either kind and any level; the share ends on the owner as its own revoke would end it | POST /api/federation/remote/{peer_id}/{grant_id}/leave | P6 W (it narrows: it ends this instance's own access to one session and nothing else; sent once, and only the owner's `ok` removes the row here) |
| Library items shared with a peer (#2128): the library grants of this instance (list); what sharing one item would send (its closure, after the credential scan; shares nothing); end one | GET /api/federation/library/grants, GET /api/federation/library/preview, POST /api/federation/library/grants/{grant_id}/revoke | P6 R/W (revoking narrows: the peer keeps a detached copy, nothing is deleted there) |
| Library items shared with a peer (#2128): share a skill or a playbook, with the skills it needs, with a paired instance (`use`; no expiry unless one is named) | POST /api/federation/library/grants | **never** (decides which prompt text another instance's agents read, and that it follows every later save) |
| Library items a peer shares with this instance (#2128): the list and each item's state; stop syncing one (the copies stay as ordinary local items); turn a waiting update down | GET /api/federation/library/shared, POST /api/federation/library/shared/{peer_id}/{grant_id}/stop, …/update/reject | P6 R/W (stopping and rejecting narrow: nothing reaches this instance's agents) |
| Library items a peer shares with this instance (#2128): review a waiting update (its diff and the local items pinning what it changes); accept it; opt into applying updates automatically | GET /api/federation/library/shared/{peer_id}/{grant_id}/update, POST …/update/accept, POST …/apply-mode | **never** (the review returns prompt text another instance wrote, so it is in no model-facing read tool; accepting puts that text into the skills and playbooks this instance's agents read, and auto-apply does so for every later update) |
| Library items shared at `edit` (#2128 P3), the owner's side: the changes peers proposed (list), one to review (its diff against the current item and this instance's re-scan); turn one down | GET /api/federation/library/proposals, GET /api/federation/library/proposals/{peer_id}/{operation_id}, POST …/reject | P6 R/W (rejecting narrows: nothing changes here) |
| Library items shared at `edit` (#2128 P3), the owner's side: accept a proposed change; opt into applying a peer's changes automatically | POST /api/federation/library/proposals/{peer_id}/{operation_id}/accept, POST /api/federation/library/grants/{grant_id}/apply-mode | **never** (the review returns prompt text another instance wrote; accepting saves it into an item this instance's agents read and every peer it is shared with, and auto-apply does so for every later change) |
| Library items a peer shares at `edit` (#2128 P3), the proposer's side: the copy's files to edit; propose a change to its owner | GET /api/federation/library/shared/{peer_id}/{grant_id}/files, POST …/propose | **never** (sends text this instance wrote to another instance, whose agents may read it once its owner accepts) |
| Continue here (#2059): start a new LOCAL session briefed from a session a peer shares (prepare, preview, create) | POST /api/federation/remote/{peer_id}/{grant_id}/continue, GET …/continue/{handle}, POST …/continue/{handle}/create | P7 W (as the handoff: it starts an agent, and the seed is shown verbatim on the card; the seed frames the shared record as data) |
| Secrets shared with a peer (#2500): the variable grants of this instance with each peer copy's status and latest deletion time, and one grant's audit (list, events); end one | GET /api/federation/variable-grants, GET …/variable-grants/{grant_id}/events, POST …/variable-grants/{grant_id}/revoke | P6 R/W (ids, states and times, never a value; revoking narrows) |
| Secrets shared with a peer (#2500): deliver ONE saved secret variable to a paired instance (level `use`, with its lease) | POST /api/federation/variable-grants | **never** (a credential leaves this instance for good: the Commander's explicit, per-secret disclosure) |
| Secrets a peer shared with this instance (#2500): the delivered copies, their state, lease and bindings | GET /api/federation/shared-variables | P6 R (never a value) |
| Secrets a peer shared with this instance (#2500): bind one into a project and decide whether its agents may request it; remove a binding | PUT /api/federation/shared-variables/{mirror_id}/bindings/{project_id}, DELETE …/bindings/{project_id} | **never** for bind (it hands a credential to a project's agents, `agent_access` included); remove is P6 W (it narrows) |
| The peer channel (#1246): the verbs ANOTHER instance calls on this one over its paired, encrypted channel (the closed table in `federation/verbs.py`: `pair.*`, `peer.*`, `share.*`, `session.*`, `terminal.frame`, `input.*`, `access.*`, `decision.answer`, `note.*`, `variable.*`) | WS /ws/fed | n/a (not an operator capability and never a browser's: a verb is reachable only after the Noise handshake with a trusted key, each owner-answered one is checked against a grant on every call, and no HQ tool or model can call one. What this instance's operator does on a peer's session is the `…/remote/…` rows above. The verb table with each verb's phase: `docs/invariants/federation.md`) |
| The peer channel (#1246): the verbs ANOTHER instance calls on this one over its paired, encrypted channel (the closed table in `federation/verbs.py`: `pair.*`, `peer.*`, `share.*`, `session.*`, `terminal.frame`, `input.*`, `access.*`, `decision.answer`, `note.*`, `library.*`) | WS /ws/fed | n/a (not an operator capability and never a browser's: a verb is reachable only after the Noise handshake with a trusted key, each owner-answered one is checked against a grant on every call, and no HQ tool or model can call one. What this instance's operator does on a peer's session is the `…/remote/…` rows above. The verb table with each verb's phase: `docs/invariants/federation.md`) |
| What's new / onboarding done flags, tour, help | POST /api/prefs `onboarded`, `whats_new_seen`; client | n/a |

#### Library
| Capability | Route(s) | HQ |
|---|---|---|
| Templates: list, read | GET /api/templates | P3 R |
| Templates: create, edit, duplicate, delete | POST/PATCH/DELETE /api/templates/{id} | P3 W (revision-checked) |
| Templates: send a template to a session (incl. secret fields typed on the card) | POST /api/templates/{id}/send, …/used | P3 W (external: types into the session) |
| Templates: suggestions (read, analyse, write me a template, dismiss) | GET/POST /api/templates/suggest*, …/write, …/suggestions/{sid}/dismiss | P3 R/W (external: AI endpoint) |
| Template images upload | POST /api/upload | n/a (HQ has no file input; it can reference an uploaded file) |
| Variables library: list (secrets show only `set` / `needs re-entry`) | GET /api/variables | P3 R |
| Variables: create / edit / delete a text variable; collections create / edit / delete; enable shared variables | POST/PATCH/DELETE /api/variables*, /api/variable-collections*, POST /api/variables/migrate | P3 W |
| Secrets: create / replace (value typed on the card), delete | POST/PATCH/DELETE /api/variables (kind secret) | P3 W (secret_input) |
| Secret files: upload / replace (file chosen on the card, or a Secret-shared chat attachment moved server-side); agent access on / off; the projects a secret is bound to; its access log | PUT /api/variables/{vid}/file; PATCH /api/variables/{vid} (`agent_access`); PUT /api/variables/{vid}/projects; GET /api/variables/{vid}/access-log | #1786 W (P4a: `list_secrets`, `secret.create` with the value typed on the card, `secret.access_on` / `access_off`, never voice- or auto-confirmed; P4b: `secret.store_attachment`, the custody-transfer move of a Secret-shared chat attachment) |
| Legacy template-variables routes (API-only) | /api/template-variables* | P3 (via the same store) |
| Project MCP servers (#2163): list, add, edit, remove; enable per project; check; review and install a package | GET/POST/PATCH/DELETE /api/mcp/servers*, PUT …/projects, POST …/check, …/review, …/install, POST …/resolve-link, GET /api/mcp/operations/{op} (+ …/stop) | have (P2 of #2163: `list_mcp_servers`; `propose_mcp` create / install / check / enable / duplicate cards, create also from a repository link the operator typed (#2353); a project's own credential through `propose_secret` create with a project, a shared one through `propose_secret` bind; never voice- or auto-confirmed, never a credential value; whether a newer release is published, from the cached daily read (#2431)) → edit and remove: #2163 (the Library page) |
| Memory: projects, notes, inbox, quarantine; export | GET /api/memory*, …/export | P3 R |
| Memory: bounded on-demand notebook discovery, indexed search and current note read | shared Memory service | **have** (#2036: current-turn refs; no startup preload) |
| HQ memory: explicit remember and confirmable correction / forget | common admission; existing cards | **have** (#2036; HQ scope only, no operational authority) |
| Learn from a correction: keep the Commander's own words as a standing rule (HQ notebook, type `rule`) or a note (HQ or a project's notebook) | POST /api/memory/{pid}/notes | **have** (#2729, `learn_from_correction`, `learn.rule` / `learn.note`, *starts*, saved at once in every mode (`ALWAYS_ACTS`), one line with Undo; the standing rules ride with every turn HQ sends a native API session) |
| Memory capture and embedding connection, test and key | /api/memory/_hq/capture; /api/memory-search/settings and …/test | **never** (operator changes consent and outbound destination) |
| Memory: on/off, edit / delete note, clear all, quarantine rewrite / delete, import preview and import, ingest | PUT/PATCH/DELETE/POST /api/memory/{pid}/* | P3 W (clear is destructive) |
| Playbooks: list, detail, authoring schema | GET /api/playbooks, /api/playbooks/{pid}, …/authoring/schema | have (`list_playbooks`, `playbook_detail`, `playbook_schema`, #1611) |
| Playbooks: projects using one, verify a deployment | GET /api/playbooks/{pid}/projects, /api/projects/{p}/playbook/verify | P4 R |
| Playbooks: create, edit (files), duplicate | POST /api/playbooks, PUT /api/playbooks/{pid}, …/duplicate | have (`propose_library`, revision-checked, the files or diff on the card, #1611) |
| Playbooks: revert an explicit format 5 upgrade to the retained format ≤4 copy (#1654) | POST /api/playbooks/{pid}/revert-format | P4 W (revision-checked; the format 5 tree is retained) |
| Playbooks: delete, set / clear default, save as new | DELETE /api/playbooks/{pid}, …/default, …/authoring/copy | P4 W |
| Playbook step prompts: import a template, compare | POST /api/playbooks/authoring/prompts/import, …/compare | P4 R/W |
| Deploy a playbook to a project: review → confirm → (create target) → bind → apply → verify | POST …/review, …/review/confirm, …/review/create-target, /api/projects/{p}/playbook/bind, …/apply | P4 W (external: writes into the project folder; secrets on the card) |
| Remove a deployment (plan, remove) | POST /api/projects/{p}/playbook/remove/plan, …/remove | P4 W (destructive) |
| Update projects from a playbook (fleet review → update; resume) | POST …/fleet/review, …/fleet/update, GET …/fleet/{op} | P4 W (external; partly done per project) |
| Playbook git: clone (New project → Clone a repository, #2519; sign-in by token or the machine's SSH keys), find and import a playbook committed in the clone; seed, remote, publish (API-only today) | /api/playbooks/clone, /api/playbooks/discover, /api/playbooks/import-folder, /api/projects/{p}/playbook/git/* | P4 W (external: network clone, git push, forge PR) |
| Gallery: browse, look inside, refresh | GET /api/gallery*, POST /api/gallery/refresh | P4 R/W (external: relay fetch) |
| Gallery: add to my playbooks / skills; compare and add an updated copy | POST /api/gallery/import, …/compare, …/update | P4 W |
| Skills: list, read; save an edited copy; create a new one | GET /api/library/skills*, POST …/copies, POST /api/library/skills | have (`list_skills`, `skill_detail`, `propose_library`, #1611; `use_skill` to follow one itself, #2849) |
| Skills: browse an outside library, read a skill in it, import it as a copy | GET /api/library/skill-sources*, POST …/{source}/refresh, …/{source}/import | have (`browse_skill_library`, then `propose_library` import, #2849) |
| Share bundles: export skills / playbooks to a file; import a file through a preview (#1714) | GET /api/share/catalog, …/imports, POST /api/share/export, …/import/preview, …/import | n/a (a file downloaded to and uploaded from this browser; HQ never moves files) |
| Automations: list, detail | GET /api/automations, /api/automations/{aid} | have (`list_automations`, `automation_detail`, #1611) |
| Automations: runs, run detail, origins, the automation as a flow (#2981) | GET /api/automations/{aid}/runs, …/runs/{run_id}, …/origins, …/{aid}/flow | P4 R |
| Automations: create, edit | POST /api/automations, PATCH /api/automations/{aid} | have (`propose_library`: saved off; an enabled one's widening edit is a consent card; a session it starts follows the permission default, #2487; never auto-choose, #1611) |
| Automations: duplicate, delete | POST/DELETE /api/automations* | P4 W |
| Actions (#2248): the gallery — every action automations can take, what it needs and how many use it (read-only) | GET /api/actions | P4 R (HQ's action tools are #2248 P4) |
| Flows (#3010): the node catalog — every action, connection, tool, playbook, specialist, webhook and automation that can become a node, and why one can't be used now (read-only) | GET /api/flows/nodes | have (`flow_parts`, #3047) |
| Flows (#3013): where a workflow's steps lie on the canvas: read, save | GET/PUT /api/flows/layout/{playbook_id}/{flow_id} | n/a (a picture for the eye; it changes no playbook) |
| Flows (#3033): what starts a playbook and which projects it is applied to (read-only) | GET /api/flows/starts/{playbook_id} | have (`flow_on_canvas`, #3047) |
| Flows (#3047): draft steps and starts as one change on the open canvas | GET /api/ask/proposals/{pid}/content | have (`propose_library` playbook edit with `starts`; shown on the canvas only, never saved or switched on by HQ) |
| Flows (#3033): one Save of the canvas, a playbook and its automations together: review, save | POST /api/flows/changes/review, POST /api/flows/changes | **never** (the operator's own Save; HQ keeps its cards for single automations) |
| Automations: a "Call a webhook" action's signing secret (make a new one, shown once) (#2248 P2) | POST /api/automations/{aid}/destination-secret | **never** (a credential) |
| Automations: "Run a playbook" (#2221 P3): what a project could run (its deployed procedures, the team the pool gives each); clear an item whose last run was interrupted | GET /api/actions/procedures, POST /api/automations/{aid}/ledger/clear | **never** (HQ never authors an unattended start, and "its outcome is unknown, start it again" is the operator's own look) |
| Webhooks (#2221): list, read (field names and types), rename, delete an unused one | GET/PATCH/DELETE /api/webhooks* | P7 R/W |
| Webhooks (#2221): create, rotate (the secret is shown once) | POST /api/webhooks, POST /api/webhooks/{wid}/rotate | **never** (a credential) |
| Automations: pause, resume, turn off, run now | POST …/pause, …/resume, …/disable, …/run | P4 W (run now starts agents) |
| Automations: enable (consent to its scope) | POST …/enable `revision, consent, scope_digest` | have (`propose_library`: the card shows the server's own scope lines; the tap is the consent, #1611) |
| Workflows (#2604): the gallery (the bundled definitions and what each needs), what a setup would do, set one up | GET /api/workflows/definitions, POST /api/workflows/preview, POST /api/workflows | have (#2731: `list_workflows` reads the gallery, bundled text and server facts only; `propose_workflow` stages the installer's own preview on a card and the tap is its install; always the operator's tap, never voice- or auto-confirmed) |
| Workflows (#2604): an install record: list, read one; change its answers, confirm a change, finish a setup, pause, resume, run now, remove; move an older install's instructions into a prompt template (#2653) | GET /api/workflows, GET/PATCH/DELETE /api/workflows/{wid}, POST …/preview, …/confirm, …/continue, …/pause, …/resume, …/run, …/template/preview, …/template | → #2603 (not HQ's in #2731: after a setup the automation is the truth, so HQ reads and changes it with its automation, template and specialist cards; an unfinished setup is continued on its own page) |
| Specialists (#1693): list | GET /api/specialists | have (`list_specialists`, #1910; archived ones listed and marked, #1938) |
| Specialists (#1693): detail | GET /api/specialists/{sid} | have (`specialist_detail`, #1938: every field and the current version) |
| Specialists (#1693): a pinned version | GET /api/specialists/{sid}/versions/{n} | P4 R |
| Specialists (#2670): what pins which version | GET /api/specialists/{sid}/usage | P4 R |
| Specialists: create, edit (a new version), archive, unarchive | POST /api/specialists, PATCH /api/specialists/{sid}, POST …/archive, …/unarchive | have (`propose_library` group `specialist`, #1938: a card each; agent, model, effort and skills by this turn's indexes — `list_agents`, `list_agent_models`, `list_skills`; revision-checked; the grade is derived, never chosen) |
| Specialists: release a held slot (#1693 S4) | POST /api/specialists/reservations/{rid}/release | P4 W (only a slot reconcile holds) |
| Mission plans (#1924, #1613 P7a): list, read one with its derived steps | GET /api/mission-plans, GET /api/mission-plans/{pid} | P5 R |
| Mission plans: archive / unarchive; save a mission's plan revision as a mission plan | POST /api/mission-plans/{pid}/archive, POST /api/missions/{mission_id}/plan/save-as-plan | P5 W (revision-checked; inert: nothing is planned or launched) |

#### Files and git (Files drawer)
| Capability | Route(s) | HQ |
|---|---|---|
| List a folder, read a file, file capabilities, raw / download | GET /api/files/* | P6 R (paths relative to the session's folder only, inside the roots) |
| Write a file (sha-bound) | POST /api/files/write | P6 W (diff on the card; displace, never overwrite) |
| Upload files / folders; collisions | POST /api/files/upload* | n/a (operator-supplied files) |
| Git: status, branches, push target, log, diff | GET /api/git/* | P6 R |
| Git: fetch, pull | POST /api/git/fetch, …/pull | P6 W (external) |
| Git: stage / unstage, commit staged, commit selected / all, settle | POST /api/git/stage, …/commit, …/commit-paths, …/settle | P6 W |
| Git: discard / revert a file | POST /api/git/discard | P6 W (destructive) |
| Git: revert a commit | POST /api/git/revert | P6 W |
| Git: switch / create branch, delete a merged branch | POST /api/git/switch, …/branch/delete | P6 W |
| Git: push | POST /api/git/push | P6 W (external) |

#### Help and the manual
| Capability | Route(s) | HQ |
|---|---|---|
| Explain how BattleLab works, a setting, a tutorial (#2249) | none: HQ reads the installed `docs/site` | have (`docs_search`, `docs_read`; without tools, the question router's `manual` route) |

#### API-only routes (no UI caller today)
| Route | HQ |
|---|---|
| POST /api/missions/{id}/message, POST /api/ask/conversations/{cid}/message | n/a (non-streaming twins of UI routes) |
| POST /api/pulse/chat | n/a (HQ is its successor; #1443 retires `pulse/chat`) |
| GET /api/agents/catalog, POST /api/agents/catalog/refresh | P6 (aliases of `/api/plugins`) |
| GET /api/perf, GET /api/system/sessions, GET /healthz, GET /api/auth-check | n/a (diagnostics / infrastructure) |
| POST /api/folders/mkdir | P1 (same as /api/fs/mkdir) |
| GET /api/structured/clients/{engine}, GET …/containment | P7 R |
| /p/*, /api/public/* | n/a (the public share visitor's surface) |
| /artifacts/* | n/a (hosted artifact bytes; HQ hands out the link, never the bytes) |

## Authority classes (#2390, epic #2070 A1)

Every `W` operation above has one **authority class**, the class of its effective action:
`reversible`, `starts`, `destructive`, `external` or `widens`. The classes are not repeated per row
here: they live in `hq_authority.CLASS_OF`, which a test pins to exactly the ids of
`ask_operations.CATALOG` (so a new operation cannot ship unclassed). Settings → AI → HQ → Authority
decides, per class, whether HQ stages a card (`ask`, the default after an upgrade) or runs it at
once (`act`). `reversible` (A1), `starts` (A1b, #2391: API session starts, connector messages,
run now, relays, `automation.edit`, `memory.edit`, `learn.rule` / `learn.note`, #2729) and `destructive` (A1c, #2396: session archive
and close, archive older, project archive and delete, `playbook.edit`, `memory.delete`; RISKY, its
own D4 switch; the bulk archives send `expect_members` so the route sweeps exactly the bound set)
can act; the session and message kinds' classes
are `hq_authority.KIND_CLASS`, pinned to the proposal kinds, and a start or send asks first after
untrusted text unless its D4 switch is on. An operation with an operator input (a folder, a
secret's value or file), a `follow_up` continuation, or a terminal start or relay
stays a card under every setting. `screen` rows always act. The locked rows (the Authority setting, HQ's
guarded prompt, the login identity) and the operator-only rows below are never reachable.

**Runs commands** (#2404, B3, `docs/invariants/hq-shell.md`) is HQ's own shell, not a UI route:
`shell_run` (a command or a script, in its own contained systemd unit) and `file_write` outside HQ's
workspace (inside it, a write is `reversible`). Proposal kind `command`; RISKY; acts only under
Full control (D10); asks first after untrusted text unless its own D4 switch is on. Never confirmed
by voice. `file_list`, `file_read` and `read_command_output` are untrusted reads.

## Never through HQ (recorded decision, §3b)

Each row is a credential, a grant of more permission or autonomy, or a tap that would approve another tap. A prompt-injected screen could turn any of them against the operator. **Turning a permission or an autonomy down is always allowed; turning it up is never.** Each row can be moved by a later operator-approved issue with its own security review.

| Group | Rows | Why |
|---|---|---|
| Credentials and identity | password, 2FA, sign out, device link, AI endpoint URL/key, chat-agent endpoint URL/key, forge token, connector setup (origin, token, test, enable, remove) | credentials; and the endpoints decide where HQ's own requests go |
| HQ's own fence | prompt edits | the guarded `ask_orchestrator` prompt is HQ's fence |
| Widening permission or autonomy | bypass defaults on (global or per project), skip permissions, approve-always grants, orchestrator on, autonomy up, AI directions auto-send on, allowed verbs widened, mission auto-choose on | HQ would grant itself or agents more power |
| Approving taps | approve or choose a staged decision, approve a tool request, answer a permission prompt | a proposal to approve a proposal removes the operator's tap |
| Running fetched code / vendor login | plugin review/install/verify/sign-in | supply-chain and credential surface |
| Outsiders driving agents | public share in "can send messages" mode | external control of an agent |
| Consent | analytics consent | consent is the operator's own act |
| Trusting another instance | federation invites, accepting one, confirming or denying a pairing, renaming a peer (#1246) | a paired instance can later be granted access to sessions; who is trusted, and under which name it is shown, is the Commander's decision |
| Sharing a session with another instance | granting a paired instance access to a session, changing that grant's expiry or level (#2054, #2057) | it decides what another instance's operator may read, and whether that instance may propose or send messages to the agent; ending a grant narrows and is allowed |
| A peer's suggestions | approving a message a paired instance suggested; reading the suggestions (#2057) | approving is the Commander's tap on another party's proposal, and an unapproved suggestion is text a third party wrote: it reaches no model before a human on this side approved it. Rejecting narrows and is allowed |
| Driving another instance's agent | suggesting or sending a message to a session a peer shares with this instance (#2057) | a model here must not instruct an agent on someone else's machine; the Commander writes those messages |


## Route map

```hq-routes
GET    /                                                                          n/a  # SPA shell
POST   /api/2fa/confirm                                                           never  # credentials
POST   /api/2fa/disable                                                           never  # credentials
POST   /api/2fa/enroll                                                            never  # credentials
POST   /api/2fa/recovery-codes                                                    never  # credentials
GET    /api/actions                                                               P4  # read: the action gallery (#2248 P1); HQ's action tools are #2248 P4
GET    /api/actions/procedures                                                    never  # the Run a playbook picker (#2221 P3): HQ never authors an unattended start
GET    /api/actions/scripts                                                       never  # the Run a script picker (#2248 P3): HQ never authors a command or picks a script
PATCH  /api/agents/budgets                                                        P2
GET    /api/agent-accounts                                                         P2  # read: pools, labels and health, never a path (#1820, HQ is its P5)
POST   /api/agent-accounts/{engine}                                                P2
POST   /api/agent-accounts/{engine}/adopt                                          never  # moves the default login's credential file and signs the plain CLI out (#2499): the operator's own confirm
PUT    /api/agent-accounts/{engine}/order                                          P2
PUT    /api/agent-accounts/{engine}/new-sessions                                   P2
GET    /api/agent-accounts/{engine}/session-account                                P2  # read: the login a session's Sign in signs in, id + label only (#2515)
PATCH  /api/agent-accounts/{engine}/{account}                                      P2
DELETE /api/agent-accounts/{engine}/{account}                                      P2
POST   /api/agent-accounts/{engine}/{account}/status                               P2  # external: the vendor's status command
POST   /api/agent-accounts/{engine}/{account}/signin/cancel                        never  # ends an interactive vendor login
POST   /api/agent-accounts/{engine}/{account}/signin/callback                      never  # carries a one-use OAuth code from the operator's browser (#2106)
POST   /api/agent-providers/{engine}                                               P2  # read (a POST: it starts the agent's local server): connected providers, offered models, default model; never a key (#2591)
POST   /api/agent-providers/{engine}/integrations/{integration}                    P2  # read: how the agent connects that provider
POST   /api/agent-providers/{engine}/integrations/{integration}/key                never  # carries an API key into the agent's store
POST   /api/agent-providers/{engine}/integrations/{integration}/signin             never  # starts an interactive vendor login
POST   /api/agent-providers/{engine}/signin/status                                 never  # part of an interactive vendor login
POST   /api/agent-providers/{engine}/signin/complete                               never  # carries a one-use vendor code
POST   /api/agent-providers/{engine}/signin/cancel                                 never  # ends an interactive vendor login
POST   /api/agent-providers/{engine}/credentials/{credential}/activate             P2
DELETE /api/agent-providers/{engine}/credentials/{credential}                      never  # deletes a credential from the agent's store
PUT    /api/agent-providers/{engine}/default-model                                 P2
POST   /api/agent-providers/{engine}/custom                                        never  # may carry an API key, and names a server the agent will send prompts to
POST   /api/agent-providers/{engine}/custom-models                                 never  # may carry an API key; an outbound request to a typed address
PUT    /api/agent-providers/{engine}/custom/{provider}                             never  # may carry an API key, and changes where the agent sends prompts
DELETE /api/agent-providers/{engine}/custom/{provider}                             never  # deletes a provider and its key
GET    /api/agents/catalog                                                        P6
PATCH  /api/agents/catalog/preferences                                            P6
POST   /api/agents/catalog/refresh                                                P6
GET    /api/agents/usage                                                          #1554  # read
POST   /api/agents/usage/refresh                                                  P2
GET    /api/agents/{engine_id}/endpoint                                           P6  # read: endpoint configured (no key)
PATCH  /api/agents/{engine_id}/endpoint                                           never  # credential + where requests go
POST   /api/agents/{engine_id}/endpoint/test                                      never  # credential + where requests go
POST   /api/ai-review/endpoint/test                                               never  # decides where HQ's requests go
GET    /api/ai-review/models                                                      P2  # read
GET    /api/ai-review/providers                                                   P2  # read: the static provider table
GET    /api/ai/activity                                                           P2  # read
GET    /api/ask/conversations                                                     n/a  # HQ itself
POST   /api/ask/conversations                                                     n/a  # HQ itself
GET    /api/ask/conversations/{cid}                                               n/a  # HQ itself
GET    /api/ask/conversations/{cid}/attachments/{aid}                     n/a  # HQ itself (a file shared in the chat, #1707)
GET    /api/ask/conversations/{cid}/page                                   never  # the picture of the website HQ is on, for the Commander's eyes only; refuses in-process calls (#2909)
POST   /api/ask/conversations/{cid}/attachments                            n/a  # HQ itself (share a file in the chat, #1707)
DELETE /api/ask/conversations/{cid}/attachments/{aid}                     n/a  # HQ itself (take back an unsent file, #1707/#1720)
DELETE /api/ask/conversations/{cid}                                               n/a  # HQ itself (delete a conversation, #1564)
DELETE /api/ask/conversations/{cid}/follow/{key:path}                             n/a  # HQ itself
POST   /api/ask/conversations/{cid}/message                                       n/a  # HQ itself
GET    /api/ask/conversations/{cid}/subagents                                     n/a  # HQ itself (a task's subagent group panel, #2398)
POST   /api/ask/conversations/{cid}/subagents/{turn_id}/{handle}/cancel           n/a  # HQ itself (the Commander's Cancel on a queued spawn, #2398; HQ cancels with `stop`)
POST   /api/ask/conversations/{cid}/message/stream                                n/a  # HQ itself
POST   /api/ask/conversations/{cid}/seen                                          n/a  # HQ itself
POST   /api/ask/conversations/{cid}/turns/{turn_id}/stop                         n/a  # HQ itself (stop one running turn, #2076)
POST   /api/ask/conversations/{cid}/turns/{turn_id}/withdraw                     n/a  # HQ itself (take back one queued question, #2103)
GET    /api/ask/proposals/{pid}/content                                           n/a  # HQ itself (a library card's draft, #1611)
POST   /api/ask/proposals/{pid}/decide                                            n/a  # HQ itself
POST   /api/ask/proposals/{pid}/undo                                              n/a  # HQ itself (the Commander's Undo of an act, #2768)
GET    /api/ask/unread                                                            n/a  # HQ itself
GET    /api/hq/acts                                                               have  # list_acts: what HQ ran itself (#2390)
GET    /api/hq/authority                                                          n/a  # HQ itself: its Authority setting, read server-side at the write boundary (#2390)
PUT    /api/hq/authority                                                          never  # locked: HQ never changes its own authority; the route refuses in-process calls (#2390)
GET    /api/hq/safeguards                                                         n/a  # HQ itself: its backstops, read server-side at every act and turn (#2740)
PUT    /api/hq/safeguards                                                         never  # locked: HQ never changes its own limits or Ask me before list; refuses in-process calls (#2740)
POST   /api/hq/stop                                                               never  # locked: the Commander's Stop; refuses in-process calls (#2740)
POST   /api/hq/resume                                                             never  # locked: HQ never resumes itself; refuses in-process calls (#2740)
GET    /api/hq/initiative                                                         n/a  # HQ itself: on its own, read server-side (#2726)
PUT    /api/hq/initiative                                                         never  # locked: HQ never changes what it may do on its own; refuses in-process calls (#2726)
POST   /api/hq/initiative/pause                                                   never  # the Commander's Pause now; refuses in-process calls (#2726)
POST   /api/hq/instructions                                                       never  # standing instructions are the Commander's own consent (#2726)
PUT    /api/hq/instructions/{iid}                                                 never  # standing instructions are the Commander's own consent (#2726)
DELETE /api/hq/instructions/{iid}                                                 never  # standing instructions are the Commander's own consent (#2726)
GET    /api/hq/proactive                                                          n/a  # HQ itself: looking for ways to help, read server-side (#2738)
GET    /api/hq/suggestions                                                        n/a  # HQ itself: its own suggestions for home, which HQ writes with suggest (#2850)
PUT    /api/hq/proactive                                                          never  # locked: HQ never turns on its own proactive mode; refuses in-process calls (#2738)
GET    /api/hq/websites                                                           n/a  # HQ itself: whether it may open websites (#2909)
PUT    /api/hq/websites                                                           never  # locked: HQ never switches on opening websites; refuses in-process calls (#2909)
GET    /api/hq/websites/logins                                                    n/a  # HQ itself: the websites it may sign in to, read server-side with web_site (#2909)
POST   /api/hq/websites/logins                                                    never  # locked: the Commander's own list, with passwords; refuses in-process calls (#2909)
PUT    /api/hq/websites/logins/{sid}                                              never  # locked, as above (#2909)
DELETE /api/hq/websites/logins/{sid}                                              never  # locked, as above (#2909)
GET    /api/hq/followups                                                          n/a  # HQ itself: its follow-ups, which HQ reads with followup_list (#2792)
DELETE /api/hq/followups/{fid}                                                    never  # the Commander's Cancel; HQ closes its own with followup_close; refuses in-process calls (#2792)
GET    /api/hq/dispatches                                                         n/a  # HQ itself (its Dispatches, #1837)
GET    /api/hq/dispatches/{bid}                                                   n/a  # HQ itself (one dispatch, #1837)
POST   /api/hq/dispatches/seen                                                    n/a  # HQ itself (the unread cursor, #1837)
GET    /api/hq/tasks                                                              n/a  # HQ itself (its running and queued turns, #2103)
POST   /api/hq/tasks/stop-all                                                     n/a  # HQ itself (stop every running turn, withdraw every queue, #2103)
GET    /api/auth-check                                                            n/a  # diagnostics
PATCH  /api/automation/{scope}                                                    P2  # down/off only; widening never
GET    /api/automations                                                           have  # list_automations
POST   /api/automations                                                           have  # propose_library automation create
GET    /api/automations/origins                                                   P4
GET    /api/automations/runs/{run_id}                                             P4
DELETE /api/automations/{aid}                                                     P4
GET    /api/automations/{aid}                                                     have  # automation_detail
GET    /api/automations/{aid}/flow                                                P4
PATCH  /api/automations/{aid}                                                     have  # propose_library automation edit (#1611)
POST   /api/automations/{aid}/disable                                             P4
POST   /api/automations/{aid}/enable                                              have  # propose_library automation enable (#1611)
POST   /api/automations/{aid}/pause                                               P4
POST   /api/automations/{aid}/resume                                              P4
POST   /api/automations/{aid}/run                                                 have  # automation.run_now: a card, or HQ's act under starts (#2391)
POST   /api/automations/{aid}/destination-secret                                  never  # a credential, shown once (#2248 P2)
POST   /api/automations/{aid}/ledger/clear                                        never  # an item whose playbook run was interrupted: the operator's own look (#2221 P3)
GET    /api/automations/{aid}/runs                                                P4
GET    /api/changelog                                                             P6  # read: what a build brought, from the cached changelog (#2013)
POST   /api/chat/new                                                              P7
GET    /api/chat/{sid}                                                            P7
POST   /api/chat/{sid}/messages                                                   P7
POST   /api/chat/{sid}/turns/{turn_id}/proposals/{proposal_id}/decide             P7
POST   /api/chat/{sid}/turns/{turn_id}/retry                                      P7
GET    /api/clusters                                                              P2  # read; HQ tools land with #1997 P5
POST   /api/clusters                                                              P2  # create, on a card (#1997 P5)
POST   /api/clusters/recluster                                                    P2  # re-cluster now (external: AI), on a card (#1997 P5)
PATCH  /api/clusters/{cid}                                                        P2  # rename / keep / let HQ rename, on a card (#1997 P5)
DELETE /api/clusters/{cid}                                                        P2  # dissolve, on a card (#1997 P5)
POST   /api/clusters/{cid}/merge                                                  P2  # on a card (#1997 P5)
GET    /api/remote-access                                                         never  # Windows desktop status
POST   /api/remote-access/viewers/{handle}/disconnect                             never  # local window only
POST   /api/remote-access/viewers/disconnect-all                                  never  # local window only
GET    /api/config                                                                n/a  # app shell read
GET    /api/connectors                                                            have
POST   /api/connectors/instances                                                  never
DELETE /api/connectors/instances/{iid}                                            never
PATCH  /api/connectors/instances/{iid}                                            never
POST   /api/connectors/instances/{iid}/capabilities                               never
GET    /api/connectors/instances/{iid}/deliveries                                 P2  # read: what a notify route sent (#1841)
GET    /api/connectors/instances/{iid}/folders                                   never  # the page's own list; HQ has list_connectors (#3039)
PUT    /api/connectors/instances/{iid}/folders                                   never  # locked: the route refuses in-process calls (#2869)
GET    /api/connectors/instances/{iid}/collections                               never  # the page's own list; HQ has list_connectors (#3039)
GET    /api/connectors/instances/{iid}/hq-inbound                                 n/a  # HQ itself: whether it reads this chat (#2739)
POST   /api/connectors/instances/{iid}/hq-inbound                                 never  # locked: the switch that lets a chat talk to HQ; the route refuses in-process calls (#2739)
GET    /api/connectors/instances/{iid}/hq-rooms                                  never  # whom HQ answers in a room, and their guardrails, are the Commander's (#2991)
POST   /api/connectors/instances/{iid}/hq-rooms                                  never  # locked: the route refuses in-process calls (#2991)
POST   /api/connectors/instances/{iid}/sign-in                                   never  # locked: the route refuses in-process calls (#3016)
POST   /api/connectors/instances/{iid}/invites                                    never  # locked: which rooms the bot is in; the route refuses in-process calls
POST   /api/connectors/instances/{iid}/notify                                     never  # consent to where notifications go (#1841)
GET    /api/connectors/instances/{iid}/recipients/candidates                      never  # consent to a messenger's recipients (#1832)
PUT    /api/connectors/instances/{iid}/recipients                                 never  # consent to a messenger's recipients (#1832)
POST   /api/connectors/instances/{iid}/test                                       never
GET    /api/dashboard/sessions                                                    P2  # read
GET    /api/engines                                                               have  # list_agents (+#1554)
GET    /api/engines/{engine_id}                                                   P6  # read
GET    /api/files/capabilities                                                    P6
GET    /api/files/list                                                            P6
GET    /api/files/raw                                                             P6
GET    /api/files/read                                                            P6
POST   /api/files/upload                                                          n/a  # operator-supplied files
POST   /api/files/upload/batch                                                    n/a  # operator-supplied files
POST   /api/files/upload/skip                                                     n/a  # operator-supplied files
POST   /api/files/write                                                           P6
POST   /api/flows/changes                                                         never  # the operator's Save of the canvas (#3033)
POST   /api/flows/changes/review                                                  never  # what that Save would change (#3033)
GET    /api/flows/layout/{playbook_id}/{flow_id}                                  n/a  # where steps lie on the canvas (#3013)
GET    /api/flows/nodes                                                           have  # read: what can become a node in a flow (#3010); HQ: flow_parts (#3047)
GET    /api/flows/starts/{playbook_id}                                            have  # read: what starts a playbook (#3033); HQ: flow_on_canvas (#3047)
PUT    /api/flows/layout/{playbook_id}/{flow_id}                                  n/a  # where steps lie on the canvas (#3013)
GET    /api/folders                                                               P1  # folder card
POST   /api/folders/mkdir                                                         P1  # folder card
GET    /api/fs/dirs                                                               P1  # folder card
POST   /api/fs/mkdir                                                              P1  # folder card
GET    /api/gallery                                                               P4
POST   /api/gallery/compare                                                       P4
GET    /api/gallery/content/{digest}                                              P4
POST   /api/gallery/import                                                        P4
GET    /api/gallery/operations/{operation}                                        P4
POST   /api/gallery/refresh                                                       P4
POST   /api/gallery/update                                                        P4
POST   /api/git/branch/delete                                                     P6
GET    /api/git/branches                                                          P6
POST   /api/git/commit                                                            P6
POST   /api/git/commit-paths                                                      P6
GET    /api/git/diff                                                              P6
POST   /api/git/discard                                                           P6
POST   /api/git/fetch                                                             P6
GET    /api/git/log                                                               P6
POST   /api/git/pull                                                              P6
POST   /api/git/push                                                              P6
GET    /api/git/push-target                                                       P6
POST   /api/git/revert                                                            P6
POST   /api/git/settle                                                            P6
POST   /api/git/stage                                                             P6
GET    /api/git/status                                                            P6
POST   /api/git/switch                                                            P6
POST   /api/handoff                                                               P7
POST   /api/handoff/prepare                                                       P7
GET    /api/library/skill-sources                                                 have  # browse_skill_library (#2849)
GET    /api/library/skill-sources/{source}                                        have  # browse_skill_library
POST   /api/library/skill-sources/{source}/import                                 have  # propose_library skill import
POST   /api/library/skill-sources/{source}/refresh                                have  # browse_skill_library reads again after an hour
GET    /api/library/skill-sources/{source}/skill                                  have  # browse_skill_library path
GET    /api/library/skills                                                        have  # list_skills
POST   /api/library/skills                                                        have  # propose_library skill create (#1611)
GET    /api/library/skills/{id}                                                   have  # skill_detail
POST   /api/library/skills/{id}/copies                                            have  # propose_library skill edit (#1611)
GET    /api/reply-shares                                                          P6  # list (#1956)
POST   /api/reply-shares                                                          never  # publishes a reply to anyone with the link: the operator's own act (#1956)
POST   /api/reply-shares/revoke-all                                               P6  # narrowing (#1956)
DELETE /api/reply-shares/{share_id}                                               P6  # narrowing (#1956)
GET    /api/share/catalog                                                         n/a  # share bundles (#1714): the export picker
GET    /api/share/imports                                                         n/a  # share bundles: which copies came from a file
POST   /api/share/export                                                          n/a  # share bundles: a file download
POST   /api/share/import/preview                                                  n/a  # share bundles: a file upload
POST   /api/share/import                                                          n/a  # share bundles: confirms an uploaded file's preview
GET    /api/mcp/servers                                                           have  # list_mcp_servers (#2163 P2)
POST   /api/mcp/servers                                                           have  # propose_mcp create, the server as a bound draft on the card (#2163 P2)
POST   /api/mcp/servers/resolve-link                                              have  # propose_mcp create with a typed repository link: resolved at staging, bound by resolution_id (#2353)
DELETE /api/mcp/servers/{sid}                                                     #2163
GET    /api/mcp/servers/{sid}                                                     have  # list_mcp_servers per-project state; the cards' facts
PATCH  /api/mcp/servers/{sid}                                                     #2163
POST   /api/mcp/servers/{sid}/check                                               have  # propose_mcp check; the outcome in words + counts
POST   /api/mcp/servers/{sid}/duplicate                                           have  # propose_mcp duplicate: a copy under a new name, bound to the original's revision (#2430)
POST   /api/mcp/servers/{sid}/sign-in                                             never  # a sign-in is a credential the operator gives in their own browser (#2472); HQ reads `needs sign-in` from list_mcp_servers and says so
POST   /api/mcp/servers/{sid}/sign-out                                            never  # ends a credential (#2472): the operator's own tap on the server's page
POST   /api/mcp/oauth/callback                                                    never  # completes the sign-in the operator's own browser started (#2472); no caller but that browser's return page
POST   /api/mcp/sign-in-probe                                                     #2163  # the wizard's question "does this address want a sign-in?"; HQ's create card has no sign-in row yet
POST   /api/mcp/servers/{sid}/updates/check                                       #2163  # #2431: HQ reads the cached hint (list_mcp_servers update_available / update_check); a fresh read stays the page's Check for updates
PUT    /api/mcp/servers/{sid}/projects                                            have  # propose_mcp enable, bound to the revision
PUT    /api/mcp/servers/{sid}/projects/{pid}/credentials                          have  # propose_secret create with project + server: the value typed on the card (#2163 P2)
POST   /api/mcp/servers/{sid}/review                                              have  # propose_mcp install runs it at staging
POST   /api/mcp/servers/{sid}/install                                             have  # propose_mcp install, the reviewed lock only
GET    /api/mcp/operations/{op_id}                                                have  # propose_mcp install: the review it waits on, the install it starts
POST   /api/mcp/operations/{op_id}/stop                                           have  # a Stop of HQ's turn while a link card stages stops the read; the wizard's Stop reading (#2353)
GET    /api/maintenance/compact                                                   P6
POST   /api/maintenance/compact                                                   P6
GET    /api/maintenance/prune                                                     P6
POST   /api/maintenance/prune                                                     P6
GET    /api/maintenance/prune/schedule                                            P6
POST   /api/maintenance/prune/schedule                                            P6
GET    /api/memory                                                                P3
POST   /api/memory-search                                                        have  # search_memory, shared scoped service (#2036)
GET    /api/memory-search/status                                                 n/a   # safe search health counts
GET    /api/memory-search/settings                                               never  # connection metadata, operator settings
PATCH  /api/memory-search/settings                                               never  # outbound destination and encrypted key
POST   /api/memory-search/test                                                   never  # operator-triggered draft destination test
PUT    /api/memory/_hq/capture                                                    never  # explicit capture consent
GET    /api/memory/{pid}/notes/{slug}                                             have  # current-turn read_memory references
POST   /api/memory/{pid}/notes                                                    have  # learn_from_correction (#2729); learned source in-process only
GET    /api/memory/{pid}                                                          P3
POST   /api/memory/{pid}/clear                                                    P3
PUT    /api/memory/{pid}/enabled                                                  P3
GET    /api/memory/{pid}/export                                                   P3
GET    /api/memory/{pid}/import                                                   P3
POST   /api/memory/{pid}/import                                                   P3
POST   /api/memory/{pid}/ingest                                                   P3
DELETE /api/memory/{pid}/notes/{slug}                                             P3
PATCH  /api/memory/{pid}/notes/{slug}                                             P3
DELETE /api/memory/{pid}/quarantine/{qid}                                         P3
PATCH  /api/memory/{pid}/quarantine/{qid}                                         P3
POST   /api/mission-directions/preview                                            P3
GET    /api/mission-plans                                                         P5
GET    /api/mission-plans/{pid}                                                   P5
POST   /api/mission-plans/{pid}/archive                                           P5
GET    /api/missions                                                              P5
POST   /api/missions                                                              #1443  # mission start
GET    /api/missions/archive-older                                                P5
POST   /api/missions/archive-older                                                P5
GET    /api/missions/{mission_id}                                                 P5
POST   /api/missions/{mission_id}/adopt                                           P5
POST   /api/missions/{mission_id}/answer                                          P5
POST   /api/missions/{mission_id}/archive                                         P5
PATCH  /api/missions/{mission_id}/autonomy                                        P5  # off only; on never
GET    /api/missions/{mission_id}/context                                         P5
POST   /api/missions/{mission_id}/detach                                          P5
POST   /api/missions/{mission_id}/dispatch                                        #1443  # mission start
POST   /api/missions/{mission_id}/message                                         n/a  # non-streaming twin
POST   /api/missions/{mission_id}/message/stream                                  P5
GET    /api/missions/{mission_id}/now                                             P5
GET    /api/missions/{mission_id}/objectives                                      P5
PATCH  /api/missions/{mission_id}/objectives                                      P5
POST   /api/missions/{mission_id}/objectives/{objective_key}/stand-down           P5
PATCH  /api/missions/{mission_id}/plan                                            P5
POST   /api/missions/{mission_id}/plan/ops                                        P5
GET    /api/missions/{mission_id}/plan/approval                                   P6
POST   /api/missions/{mission_id}/plan/approve                                    never  # the Commander's tap (D3)
POST   /api/missions/{mission_id}/plan/approval/revoke                            P6
POST   /api/missions/{mission_id}/plan/consent                                    never  # standing consent is the Commander's
POST   /api/missions/{mission_id}/plan/consent/revoke                             P6
GET    /api/missions/{mission_id}/plan/revisions/{revision}                       P5
GET    /api/missions/{mission_id}/plan/team                                       P5
GET    /api/missions/{mission_id}/plan/team/choices                               P5
POST   /api/missions/{mission_id}/plan/save-as-plan                               P5
POST   /api/missions/{mission_id}/plan                                            P5
POST   /api/missions/{mission_id}/procedure                                       P5
GET    /api/missions/{mission_id}/procedures/{index}/inputs                       P5
GET    /api/missions/{mission_id}/procedures/projects                             P5
GET    /api/missions/{mission_id}/procedures                                      P5
POST   /api/missions/{mission_id}/relay                                           have  # mission.relay (propose_relay): a card, or HQ's act under starts (#2391)
GET    /api/missions/{mission_id}/screen/{session_key:path}                       P5
GET    /api/missions/{mission_id}/debrief                                         P5
POST   /api/missions/{mission_id}/debrief                                         P5
GET    /api/missions/{mission_id}/shelf                                           P5
PATCH  /api/missions/{mission_id}/shelf/{item_id}                                 P5
GET    /api/missions/{mission_id}/shelf/{item_id}/diff                            P5
GET    /api/missions/{mission_id}/shelf/{item_id}/raw                             n/a  # file bytes
POST   /api/missions/{mission_id}/spawn                                           P5
GET    /api/missions/{mission_id}/steps                                           P6
GET    /api/missions/{mission_id}/steps/{step_id}/values                          P6  # #3054: an agent's words, read as data
POST   /api/missions/{mission_id}/steps/{step_id}/start                           never  # the operator's tap; HQ's runner starts under an approval (#1951)
POST   /api/missions/{mission_id}/steps/{step_id}/stop                            P6
POST   /api/missions/{mission_id}/steps/{step_id}/hold                            never  # the operator's (clearing lets HQ start it)
POST   /api/missions/{mission_id}/budget                                          never  # caps are the operator's (raising widens)
POST   /api/missions/{mission_id}/steps/pause                                     P6  # narrows
POST   /api/missions/{mission_id}/steps/continue                                  never  # the operator's confirmation
POST   /api/missions/{mission_id}/steps/stop-all                                  P6  # narrows
POST   /api/missions/{mission_id}/state                                           P5
POST   /api/missions/{mission_id}/turns/{turn_id}/ack                             P5
POST   /api/missions/{mission_id}/unarchive                                       P5
POST   /api/needs-you/{session_id:path}/report/answer                             never  # the Commander's option tap IS the approval (#1882)
POST   /api/needs-you/{session_id:path}/report/dismiss                            P2  # dismiss an agent's report (#1882)
POST   /api/password                                                              never  # credentials
GET    /api/perf                                                                  n/a  # diagnostics
GET    /api/playbooks                                                             have  # list_playbooks
POST   /api/playbooks                                                             have  # propose_library playbook create (#1611)
POST   /api/playbooks/authoring/copy                                              P4
POST   /api/playbooks/authoring/prompts/compare                                   P4
POST   /api/playbooks/authoring/prompts/import                                    P4
GET    /api/playbooks/authoring/schema                                            have  # playbook_schema
POST   /api/playbooks/clone                                                       P4
GET    /api/playbooks/clone/{operation}                                           P4
POST   /api/playbooks/discover                                                    P4
POST   /api/playbooks/import-folder                                               P4
DELETE /api/playbooks/{pid}                                                       P4
GET    /api/playbooks/{pid}                                                       have  # playbook_detail
PUT    /api/playbooks/{pid}                                                       have  # propose_library playbook edit (#1611)
DELETE /api/playbooks/{pid}/default                                               P4
PUT    /api/playbooks/{pid}/default                                               P4
POST   /api/playbooks/{pid}/duplicate                                             have  # propose_library playbook duplicate (#1611)
POST   /api/playbooks/{pid}/fleet/review                                          P4
POST   /api/playbooks/{pid}/fleet/update                                          P4
GET    /api/playbooks/{pid}/fleet/{operation}                                     P4
GET    /api/playbooks/{pid}/projects                                              P4
POST   /api/playbooks/{pid}/revert-format                                         P4  # #1654: revert an explicit format 5 upgrade
POST   /api/playbooks/{pid}/review                                                P4
POST   /api/playbooks/{pid}/review/confirm                                        P4
POST   /api/playbooks/{pid}/review/create-target                                  P4
GET    /api/plugins                                                               P6
POST   /api/plugins/activate                                                      P6
POST   /api/plugins/disable                                                       P6
POST   /api/plugins/feed/refresh                                                  P6
POST   /api/plugins/install                                                       never  # runs fetched code / vendor login
GET    /api/plugins/operations/{operation_id}                                     P6
POST   /api/plugins/operations/{operation_id}/cancel                              P6
POST   /api/plugins/operations/{operation_id}/signin/callback                     never  # carries a one-use OAuth code from the operator's browser (#2106)
POST   /api/plugins/recover                                                       P6
POST   /api/plugins/reload                                                        P6
POST   /api/plugins/remove                                                        P6
POST   /api/plugins/review                                                        never  # runs fetched code / vendor login
POST   /api/plugins/signin                                                        never  # runs fetched code / vendor login
POST   /api/plugins/verify                                                        never  # runs fetched code / vendor login
GET    /api/plugins/{plugin_id}/generations/{generation_id}/activation            never  # plugin install surface
GET    /api/plugins/{plugin_id}/generations/{generation_id}/endpoint              never  # plugin install surface
PATCH  /api/plugins/{plugin_id}/generations/{generation_id}/endpoint              never  # plugin install surface
POST   /api/plugins/{plugin_id}/generations/{generation_id}/endpoint/test         never  # plugin install surface
POST   /api/prefs                                                                 prefs  # per field: see the prefs map
DELETE /api/profile/avatar                                                        n/a  # an image the operator picks in a file chooser (#1931)
GET    /api/profile/avatar                                                        n/a  # upload bytes
POST   /api/profile/avatar                                                        n/a  # an image the operator picks in a file chooser (#1931)
GET    /api/projects                                                              have  # list_projects (archived + counts in P1)
POST   /api/projects                                                              P1
POST   /api/projects/auto-sort                                                    P1
DELETE /api/projects/{pid}                                                        P1
PATCH  /api/projects/{pid}                                                        P1  # name/colour/folders P1; launch_defaults P2; launch_defaults.bypass on never
POST   /api/projects/{pid}/archive                                                P1
POST   /api/projects/{pid}/unarchive                                              P1
GET    /api/projects/{project}/playbook                                           P4
POST   /api/projects/{project}/playbook/apply                                     P4
POST   /api/projects/{project}/playbook/bind                                      P4
POST   /api/projects/{project}/playbook/git/publish                               P4
POST   /api/projects/{project}/playbook/git/publish/plan                          P4
POST   /api/projects/{project}/playbook/git/remote                                P4
POST   /api/projects/{project}/playbook/git/remote/plan                           P4
POST   /api/projects/{project}/playbook/git/seed                                  P4
GET    /api/projects/{project}/playbook/git/{operation}                           P4
POST   /api/projects/{project}/playbook/remove                                    P4
POST   /api/projects/{project}/playbook/remove/plan                               P4
GET    /api/projects/{project}/playbook/verify                                    P4
GET    /api/prompts                                                               P2  # read
PATCH  /api/prompts/{pid}                                                         never  # HQ's own fence
GET    /api/public/avatar                                                         n/a  # public share visitor surface
POST   /api/public/calls                                                          n/a  # public share visitor surface: a link's call (#2518 P3)
DELETE /api/public/calls/{call_id}                                                n/a  # public share visitor surface: hanging up a link's call
GET    /api/public/events                                                         n/a  # public share visitor surface
POST   /api/public/interrupt                                                      n/a  # public share visitor surface
POST   /api/public/name                                                           n/a  # public share visitor surface
GET    /api/public/room                                                           n/a  # a room link's visitor surface (#2527 P5)
GET    /api/public/room/messages                                                  n/a  # a room link's visitor surface (#2527 P5)
POST   /api/public/room/messages                                                  n/a  # a room link's visitor writes (#2527 P5)
POST   /api/public/room/seen                                                      n/a  # a room link's visitor surface (#2866)
GET    /api/public/reply/{share_id}                                               n/a  # reply-link visitor surface: ciphertext only (#1956)
POST   /api/public/send-now                                                       n/a  # public share visitor surface
POST   /api/public/seen                                                           n/a  # public share visitor surface (#2866)
GET    /api/public/session                                                        n/a  # public share visitor surface
GET    /api/public/share                                                          n/a  # public share visitor surface
POST   /api/public/turns                                                          n/a  # public share visitor surface
POST   /api/public/unlock                                                         n/a  # public share visitor surface
POST   /api/public/upload                                                         n/a  # public share visitor surface
GET    /api/public/uploads/{image}                                                n/a  # public share visitor surface
WS     /api/public/voice                                                          n/a  # public share visitor surface: the link's call itself (#2518 P3)
GET    /api/pulse                                                                 P2
POST   /api/pulse/actions/{action_id}/approve                                     never  # a tap approving a tap
POST   /api/pulse/actions/{action_id}/choose                                      never  # a tap approving a tap
POST   /api/pulse/actions/{action_id}/reject                                      P2
POST   /api/pulse/chat                                                            n/a  # HQ's predecessors
GET    /api/pulse/evidence/{session_id:path}                                      P2
GET    /api/pulse/needs-you                                                       have
GET    /api/pulse/needs-you/{session_id:path}/details                             P2
POST   /api/pulse/needs-you/{session_id:path}/dismiss                             P2
GET    /api/pulse/notifications                                                   have
POST   /api/pulse/notifications/clear-settled                                     P2
POST   /api/pulse/notifications/dismiss                                           P2
POST   /api/pulse/notifications/read                                              P2
POST   /api/pulse/orchestrate                                                     P2
GET    /api/pulse/orchestrator                                                    P2
GET    /api/pulse/push/key                                                        P2
POST   /api/pulse/push/subscribe                                                  device  # browser push permission
POST   /api/pulse/push/unsubscribe                                                P2
GET    /api/pulse/recap                                                           P2
POST   /api/pulse/recap                                                           P2
GET    /api/scrollback                                                            P6
POST   /api/scrollback/clear                                                      P6
GET    /api/sessions                                                              P1
GET    /api/sessions/capacity                                                     P6
POST   /api/sessions/archive-older                                                P1
GET    /api/sessions/{sid}                                                        P1
POST   /api/sessions/{sid}/archive                                                P1
POST   /api/sessions/{sid}/archive-with-subagents                                 P1  # archive a main session with its subagents (#2325)
GET    /api/sessions/{sid}/attention                                              P1  # the subagents that need you, any depth (#2325)
GET    /api/sessions/{sid}/children                                               P1  # a main session's subagents, lazily (#2325)
PUT    /api/sessions/{sid}/cluster                                                P2  # move to a cluster / back to HQ's choice, on a card (#1997 P5)
POST   /api/sessions/{sid}/color                                                  P1
POST   /api/sessions/{sid}/driver                                                 never  # hand back to HQ: the Commander's own, refused in-process (#2397)
POST   /api/sessions/{sid}/driver/adopt                                           have  # session.adopt, in-process only (#2397)
GET    /api/sessions/{sid}/draft                                                  P7  # drafts
PUT    /api/sessions/{sid}/draft                                                  P7  # drafts
POST   /api/sessions/{sid}/favorite                                               P1
GET    /api/sessions/{sid}/history                                                P1
PATCH  /api/sessions/{sid}/metadata                                               P1
POST   /api/sessions/{sid}/orchestrator-exclude                                   P1
POST   /api/sessions/{sid}/parent                                                 P1  # nest under a main session / make main session (#2719)
POST   /api/sessions/{sid}/rename                                                 P1
POST   /api/sessions/{sid}/review                                                 P1
POST   /api/sessions/{sid}/review-exclude                                         P1
POST   /api/sessions/{sid}/tag                                                    P1
POST   /api/sessions/{sid}/unarchive                                              P1
POST   /api/sessions/{sid}/unfavorite                                             P1
GET    /api/shares                                                                P6
POST   /api/shares                                                                P6
POST   /api/shares/revoke-all                                                     P6
DELETE /api/shares/{share_id}                                                     P6
PATCH  /api/shares/{share_id}                                                     never  # guardrails: what the agent is told for outsiders (#2518)
GET    /api/structured/clients/{engine}                                           P7
GET    /api/structured/clients/{engine}/models                                    P7
POST   /api/structured/sessions                                                   P7  # API/chat agents on new sessions
GET    /api/structured/sessions/{key}                                             P7
GET    /api/structured/sessions/{key}/containment                                 P7
POST   /api/structured/sessions/{key}/decisions                                   P7  # answers only; approve/always never (see ledger)
GET    /api/structured/sessions/{key}/events                                      P7
GET    /api/structured/sessions/{key}/history                                     P7
POST   /api/structured/sessions/{key}/interrupt                                   have  # session.interrupt (#2397)
POST   /api/structured/sessions/{key}/send-now                                    P7
POST   /api/structured/sessions/{key}/seen                                        never  # a person has read it; a model never says so (#2866)
POST   /api/structured/sessions/{key}/skip-permissions                            never  # widens permission
POST   /api/structured/sessions/{key}/start                                       P7
POST   /api/structured/sessions/{key}/stop                                        P1  # close
GET    /api/structured/sessions/{key}/switch                                      P7  # account + model view (#2588)
POST   /api/structured/sessions/{key}/switch                                      never  # moves the session to another login (#2588)
POST   /api/structured/sessions/{key}/turns                                       have  # session.send into a session HQ drives (#2397)
POST   /api/structured/sessions/{key}/withdraw                                    have  # session.withdraw (#2397)
GET    /api/telemetry                                                             P2  # read: CPU, RAM, HQ tokens (footer)
GET    /api/system                                                                P6
GET    /api/system/resources                                                      P6
POST   /api/system/resources                                                      P6
GET    /api/system/sessions                                                       n/a  # diagnostics
GET    /api/template-variables                                                    P3
POST   /api/template-variables                                                    P3
DELETE /api/template-variables/{name}                                             P3
PATCH  /api/template-variables/{name}                                             P3
GET    /api/specialists                                                           have  # list_specialists (#1910)
POST   /api/specialists                                                           have  # propose_library specialist create (#1938)
GET    /api/specialists/{sid}                                                     have  # specialist_detail (#1938)
PATCH  /api/specialists/{sid}                                                     have  # propose_library specialist edit (#1938)
POST   /api/specialists/{sid}/archive                                             have  # propose_library specialist archive (#1938)
POST   /api/specialists/{sid}/unarchive                                           have  # propose_library specialist unarchive (#1938)
POST   /api/specialists/reservations/{rid}/release                                P4
GET    /api/specialists/{sid}/usage                                               P4
GET    /api/specialists/{sid}/versions/{n}                                        P4
GET    /api/templates                                                             P3
POST   /api/templates                                                             P3
POST   /api/templates/suggest                                                     P3
GET    /api/templates/suggestions                                                 P3
POST   /api/templates/suggestions/{sid}/dismiss                                   P3
POST   /api/templates/write                                                       P3
DELETE /api/templates/{tid}                                                       P3
PATCH  /api/templates/{tid}                                                       P3
POST   /api/templates/{tid}/send                                                  P3
POST   /api/templates/{tid}/used                                                  P3
POST   /api/update/apply                                                          P6
GET    /api/update/check                                                          P6
GET    /api/update/progress                                                       P6
GET    /api/update/settings                                                       P6
POST   /api/update/settings                                                       P6
POST   /api/upload                                                                n/a  # operator-supplied files
GET    /api/uploads/{stored}                                                      n/a  # upload bytes
POST   /api/variable-collections                                                  P3
DELETE /api/variable-collections/{cid}                                            P3
PATCH  /api/variable-collections/{cid}                                            P3
GET    /api/variables                                                             P3
POST   /api/variables                                                             P3
POST   /api/variables/migrate                                                     P3
DELETE /api/variables/{vid}                                                       P3
PATCH  /api/variables/{vid}                                                       P3
PUT    /api/variables/{vid}/file                                                  #1786  # secret files (P4 of #1786)
GET    /api/variables/{vid}/access-log                                            #1786  # secret access log (P4 of #1786)
PUT    /api/variables/{vid}/projects                                              have  # propose_secret bind: adds projects only, never voice (#2163 P2)
GET    /api/version                                                               n/a  # app shell read
GET    /api/brand                                                                 n/a  # Settings → Brand's editor; HQ already speaks the brand through its prompts ({product}, #2551 W1)
PUT    /api/brand                                                                 never  # the instance's public identity and its AGPL source link: the operator's own act (#2551 W2)
POST   /api/brand/preview                                                         n/a  # the Brand form's own live check (#2551 W2)
GET    /api/brand/beneath/{role}                                                  n/a  # the pack's file a removal brings back, for the Brand form's preview (#2551 W2)
GET    /api/brand/export                                                          n/a  # a download of the brand pack (#2551 W2)
POST   /api/brand/import                                                          never  # replaces the instance's public identity, as PUT (#2551 W2)
GET    /api/brand/services                                                        n/a  # Settings → About → Services: what the deck reaches and who runs it (#2551 W6)
GET    /api/brand/edition                                                         n/a  # Settings → About → Edition: which edition runs and why it can or can't be switched (#2858)
PUT    /api/brand/edition                                                         never  # switches the white-label edition: the operator's own act, the route refuses in-process calls (#2858)
GET    /brand/{brand_hash}/{name}                                                 n/a  # the brand's public files (logo, icon, manifest; #2551 W1)
GET    /brand/{brand_hash}/hq/{contact_id}/{name}                                 n/a  # a brand contact's portrait or loop (#2634 W3)
GET    /api/hq/contacts                                                           n/a  # HQ's own roster: who answers, read server-side (#2634 W3)
GET    /api/hq/contacts/editor                                                    n/a  # Settings → HQ → Contacts' editor (#2634 W3)
POST   /api/hq/contacts                                                           never  # HQ's contacts and their personalities: the operator's own act (#2634 W3)
PATCH  /api/hq/contacts/{contact_id}                                              never  # who HQ is, as Contacts (#2634 W3)
DELETE /api/hq/contacts/{contact_id}                                              never  # who HQ is, as Contacts (#2634 W3)
POST   /api/hq/contacts/order                                                     never  # who HQ is, as Contacts (#2634 W3)
PUT    /api/hq/contacts/generals                                                  never  # the Generals package on or off (#2634 W3)
GET    /change-password                                                           never  # identity
POST   /change-password                                                           never  # identity
GET    /healthz                                                                   n/a  # diagnostics
POST   /hooks/a/{aid}                                                             n/a  # the retired review loop's address: the uniform 404 for every id (#2202, #2222)
POST   /hooks/w/{wid}                                                             n/a  # a list webhook's signed delivery, not an operator action (#2221)
GET    /link/approve                                                              never  # identity
POST   /link/approve                                                              never  # identity
POST   /link/deny                                                                 never  # identity
GET    /link/qr                                                                   never  # identity
POST   /link/start                                                                never  # identity
GET    /link/status                                                               never  # identity
GET    /login                                                                     never  # identity
POST   /login                                                                     never  # identity
POST   /login/totp                                                                never  # identity
POST   /logout                                                                    never  # identity
GET    /api/artifacts                                                             have
GET    /api/artifacts/settings                                                    never  # widens agents
PUT    /api/artifacts/settings                                                    never  # widens agents
GET    /api/artifacts/activation                                                  never  # widens agents
PUT    /api/artifacts/activation                                                  never  # widens agents
GET    /api/artifacts/{aid}                                                       have
GET    /api/artifacts/{ref}/inline                                                n/a  # the relay preview's document (#2508); HQ hands out the page link
DELETE /api/artifacts/{aid}                                                       never  # destructive
POST   /api/artifacts/{aid}/share                                                 never  # public exposure
DELETE /api/artifacts/{aid}/share                                                 never  # the share's own control
GET    /artifacts/p/{public_id}                                                   n/a  # hosted bytes
GET    /artifacts/p/{public_id}/{rest:path}                                       n/a  # the public viewer page (#2068)
GET    /artifacts/p/{public_id}/~/{rest:path}                                     n/a  # hosted bytes
GET    /artifacts/p/{public_id}/~meta                                             n/a  # the public viewer's title/kind/time
POST   /artifacts/p/{public_id}/~unlock                                           n/a  # a visitor's password unlock (#2217)
GET    /artifacts/p/{public_id}/~u/{token}/{rest:path}                            n/a  # hosted bytes behind a password (#2217)
GET    /artifacts/p/{public_id}/~u/{token}                                        n/a  # hosted bytes behind a password (#2217)
GET    /artifacts/o/{token}                                                       n/a  # the operator's own viewer page (#2270)
GET    /artifacts/o/{token}/{rest:path}                                           n/a  # the operator's own viewer page (#2270)
GET    /artifacts/o/{token}/~meta                                                 n/a  # the own viewer's title/kind/time (#2270)
GET    /artifacts/v/{token}/{rest:path}                                           n/a  # hosted bytes
GET    /artifacts/v/{token}                                                       n/a  # hosted bytes
GET    /artifacts/i/{ref}                                                         n/a  # a repository item's hosted bytes (#2347)
GET    /artifacts/i/{ref}/{rest:path}                                             n/a  # a repository item's hosted bytes (#2347)
GET    /api/repos                                                                 P4  # read: repositories hosted here (#2347 P1)
POST   /api/repos                                                                 P4
GET    /api/repos/{rid}                                                           P4
PATCH  /api/repos/{rid}                                                           P4
DELETE /api/repos/{rid}                                                           never  # destructive
GET    /api/repos/{rid}/items                                                     P4
POST   /api/repos/{rid}/items                                                     never  # chooses what paired instances read once shared (P2)
DELETE /api/repos/{rid}/items/{iid}                                               never  # destructive
GET    /api/rooms                                                                #2527  # rooms (#2527 P1): HQ joins a room in P2
POST   /api/rooms                                                                #2527
GET    /api/rooms/{rid}                                                          #2527
PATCH  /api/rooms/{rid}                                                          #2527
DELETE /api/rooms/{rid}                                                          never  # destructive
GET    /api/rooms/{rid}/messages                                                 #2527
POST   /api/rooms/{rid}/messages                                                 #2527
POST   /api/rooms/{rid}/seen                                                      never  # a person has read it; a model never says so (#2866)
POST   /api/rooms/{rid}/bots                                                     #2527
PATCH  /api/rooms/{rid}/bots/{mid}                                               #2527
DELETE /api/rooms/{rid}/bots/{mid}                                               #2527
POST   /api/rooms/{rid}/dispatches/{did}/send-again                              #2527
POST   /api/rooms/{rid}/dispatches/{did}/check                                   #2527
GET    /api/rooms/{rid}/peers                                                     P6  # the paired instances a room can invite (#2594)
POST   /api/rooms/{rid}/peers                                                     never  # decides what another instance may read of a room
POST   /api/rooms/{rid}/peers/{grant_id}/end                                      P6  # narrows: ends one paired instance's access
PATCH  /api/rooms/{rid}/peers/{grant_id}/bots                                     never  # decides what another instance may do (#2597)
GET    /api/federation/remote-rooms                                               P6  # rooms peers invite this instance into (#2594)
GET    /api/federation/remote-rooms/{peer_id}/{room_id}/events                    never  # people writing to people, never model input
GET    /api/federation/remote-rooms/{peer_id}/{room_id}/history                   never  # people writing to people, never model input
GET    /api/federation/remote-rooms/{peer_id}/{room_id}/messages/{client_key}     P6  # read: what became of one's own message, no text
POST   /api/federation/remote-rooms/{peer_id}/{room_id}/messages                  never  # a model never speaks in another instance's room
POST   /api/federation/remote-rooms/{peer_id}/{room_id}/seen                      never  # a person has read it; a model never says so (#2866)
POST   /api/federation/remote-rooms/{peer_id}/{room_id}/leave                     P6  # narrows: gives up one room
GET    /api/federation/remote-rooms/{peer_id}/{room_id}/bots                      P6  # one's own bots there and their states (#2597)
POST   /api/federation/remote-rooms/{peer_id}/{room_id}/bots                      never  # a session taking turns from another instance's people
PATCH  /api/federation/remote-rooms/{peer_id}/{room_id}/bots/{bot_id}             never  # can widen who starts its turns
DELETE /api/federation/remote-rooms/{peer_id}/{room_id}/bots/{bot_id}             P6  # narrows: takes one's bot out
GET    /artifacts/{ref}                                                           n/a  # hosted bytes
GET    /artifacts/{ref}/{rest:path}                                               n/a  # hosted bytes
GET    /p/                                                                        n/a  # public share visitor surface
GET    /p/{token}                                                                 n/a  # public share visitor surface
GET    /r/                                                                        n/a  # reply-link visitor surface (#1956)
GET    /r/{share_id}                                                              n/a  # reply-link visitor surface (#1956)
GET    /{spa_path:path}                                                           n/a  # SPA shell
WS     /ws/term/{sid}                                                             P7  # terminal input; text nudges: have (send_nudge)
WS     /ws/plugins/signin/{operation_id}                                          never  # interactive vendor login
GET    /api/federation                                                            P6  # peers and their state (#1246)
POST   /api/federation/invites                                                    never  # trusting another instance
DELETE /api/federation/invites/{invite_id}                                        never  # part of the pairing the Commander runs
POST   /api/federation/pairings                                                   never  # trusting another instance
POST   /api/federation/pairings/{pairing_id}/confirm                              never  # the Commander compares the short code
POST   /api/federation/pairings/{pairing_id}/deny                                 never  # part of the pairing the Commander runs
PATCH  /api/federation/peers/{peer_id}                                            never  # the name a trusted instance is shown under
POST   /api/federation/peers/{peer_id}/revoke                                     P6  # narrows: ends trust in a peer
GET    /api/federation/grants                                                     P6  # what this instance shares with peers (#2054)
POST   /api/federation/grants                                                     never  # decides what another instance may read
PATCH  /api/federation/grants/{grant_id}                                          never  # decides for how long another instance may read
POST   /api/federation/grants/{grant_id}/revoke                                   P6  # narrows: ends one grant
GET    /api/federation/remote                                                     P6  # sessions peers share with this instance (#2054)
GET    /api/federation/remote/{peer_id}/{grant_id}/snapshot                       P6  # read a shared session (view only)
GET    /api/federation/remote/{peer_id}/{grant_id}/events                         P6  # read: cursors and kinds
POST   /api/federation/remote/{peer_id}/{grant_id}/seen                           never  # a person has read it; a model never says so (#2866)
GET    /api/federation/remote/{peer_id}/{grant_id}/history                        P6  # read: older turns
GET    /api/federation/remote/{peer_id}/{grant_id}/frame                          P6  # read: a shared terminal's screen as text (#2056)
GET    /api/federation/suggestions                                                never  # unapproved text another party wrote (#2057)
POST   /api/federation/suggestions/{suggestion_id}/approve                        never  # the Commander's tap on another party's proposal
POST   /api/federation/suggestions/{suggestion_id}/reject                         P6  # narrows: declines a peer's suggestion
POST   /api/federation/remote/{peer_id}/{grant_id}/suggest                        never  # a model must not send to another instance's agent
POST   /api/federation/remote/{peer_id}/{grant_id}/turns                          never  # a model must not send to another instance's agent
GET    /api/federation/remote/{peer_id}/{grant_id}/suggestions                    P6  # read: one's own suggestions' ids and states, no text
POST   /api/federation/remote/{peer_id}/{grant_id}/suggestions/{suggestion_id}/withdraw  P6  # narrows: takes a suggestion back
GET    /api/federation/remote/{peer_id}/{grant_id}/operations/{client_key}         P6  # read: what became of one's own message, a state and no text (#2061)
POST   /api/federation/remote/{peer_id}/{grant_id}/send-now                        never  # a model must not send to another instance's agent (#2518)
POST   /api/federation/remote/{peer_id}/{grant_id}/uploads                         never  # part of a message to another instance's agent (#2518)
POST   /api/federation/remote/{peer_id}/{grant_id}/uploads/{upload_id}             never  # part of a message to another instance's agent (#2518)
POST   /api/federation/remote/{peer_id}/{grant_id}/uploads/{upload_id}/end         never  # part of a message to another instance's agent (#2518)
POST   /api/federation/remote/{peer_id}/{grant_id}/uploads/{upload_id}/cancel      never  # part of a message to another instance's agent (#2518)
GET    /api/federation/access-requests                                            never  # a peer's own words: its note on a request (#2059)
POST   /api/federation/access-requests/{request_id}/decline                       P6  # narrows: declines a request for more access
GET    /api/federation/grants/{grant_id}/notes                                    never  # notes are between two operators, never model input
POST   /api/federation/grants/{grant_id}/notes                                    never  # a note is a person's message to a person
POST   /api/federation/grants/{grant_id}/notes/read                               never  # part of reading the notes
PATCH  /api/federation/grants/{grant_id}/notes/{note_id}                          never  # a note is a person's message to a person
DELETE /api/federation/grants/{grant_id}/notes/{note_id}                          never  # a note is a person's message to a person
POST   /api/federation/grants/{grant_id}/notes/{note_id}/hide                     P6  # narrows: hides a note from the peer
POST   /api/federation/remote/{peer_id}/{grant_id}/access                         never  # asks another operator for authority
GET    /api/federation/remote/{peer_id}/{grant_id}/access                         P6  # read: a level and a request's state
POST   /api/federation/remote/{peer_id}/{grant_id}/access/withdraw                P6  # narrows: takes one's own access request back (#2062)
POST   /api/federation/remote/{peer_id}/{grant_id}/leave                          P6  # narrows: gives up one share a peer makes with this instance (#2201)
POST   /api/federation/remote/{peer_id}/{grant_id}/decisions                      never  # a model must not answer for another instance's agent
GET    /api/federation/remote/{peer_id}/{grant_id}/notes                          never  # notes are never model input
POST   /api/federation/remote/{peer_id}/{grant_id}/notes                          never  # a note is a person's message to a person
POST   /api/federation/remote/{peer_id}/{grant_id}/notes/read                     never  # part of reading the notes
PATCH  /api/federation/remote/{peer_id}/{grant_id}/notes/{note_id}                never  # a note is a person's message to a person
DELETE /api/federation/remote/{peer_id}/{grant_id}/notes/{note_id}                never  # a note is a person's message to a person
POST   /api/federation/remote/{peer_id}/{grant_id}/continue                       P7  # Continue here: prepare a brief (#2059)
GET    /api/federation/remote/{peer_id}/{grant_id}/continue/{handle}              P7  # Continue here: the prepared brief again
POST   /api/federation/remote/{peer_id}/{grant_id}/continue/{handle}/create       P7  # Continue here: starts a new local session
GET    /api/federation/variable-grants                                            P6  # secrets shared with peers: statuses and times, never a value (#2500)
POST   /api/federation/variable-grants                                            never  # discloses a credential to another instance
POST   /api/federation/variable-grants/{grant_id}/revoke                          P6  # narrows: ends one secret grant
GET    /api/federation/variable-grants/{grant_id}/events                          P6  # read: one secret grant's audit, never a value
GET    /api/federation/shared-variables                                           P6  # secrets peers delivered here: states, never a value
PUT    /api/federation/shared-variables/{mirror_id}/bindings/{project_id}         never  # hands a delivered credential to a project's agents
DELETE /api/federation/shared-variables/{mirror_id}/bindings/{project_id}         P6  # narrows: removes one binding
GET    /api/federation/library/grants                                             P6  # Library items this instance shares with peers (#2128)
GET    /api/federation/library/preview                                            P6  # what a share would send (this instance's own items), shares nothing
POST   /api/federation/library/grants                                             never  # decides which prompt text another instance's agents follow
POST   /api/federation/library/grants/{grant_id}/revoke                           P6  # narrows: ends one library grant (the peer keeps a detached copy)
GET    /api/federation/library/shared                                             P6  # Library items peers share with this instance (#2128)
GET    /api/federation/library/shared/{peer_id}/{grant_id}/update                 never  # prompt text another instance wrote, before it is accepted
POST   /api/federation/library/shared/{peer_id}/{grant_id}/update/accept          never  # puts another instance's text where agents read it
POST   /api/federation/library/shared/{peer_id}/{grant_id}/update/reject          P6  # narrows: turns one waiting update down
POST   /api/federation/library/shared/{peer_id}/{grant_id}/apply-mode             never  # auto-apply widens: every later update reaches agents unreviewed
POST   /api/federation/library/shared/{peer_id}/{grant_id}/stop                   P6  # narrows: stops syncing (the copies stay)
POST   /api/federation/library/grants/{grant_id}/apply-mode                       never  # auto-apply widens: every later proposed change is saved unreviewed (#2128 P3)
GET    /api/federation/library/proposals                                          P6  # changes peers proposed to this instance's items: titles and states, no text
GET    /api/federation/library/proposals/{peer_id}/{operation_id}                 never  # prompt text another instance wrote, before it is accepted
POST   /api/federation/library/proposals/{peer_id}/{operation_id}/accept          never  # saves another instance's text where agents read it
POST   /api/federation/library/proposals/{peer_id}/{operation_id}/reject          P6  # narrows: turns one proposed change down
GET    /api/federation/library/shared/{peer_id}/{grant_id}/files                  P6  # the files of a copy a peer shares at edit (already in the Library)
POST   /api/federation/library/shared/{peer_id}/{grant_id}/propose                never  # sends this instance's text to another instance
GET    /api/federation/repo-access                                                P6  # read: every peer's access to repositories hosted here (#2347 P2)
GET    /api/federation/repos/{repo_id}/access                                     P6  # read: who has access to one repository
POST   /api/federation/repos/{repo_id}/access                                     never  # decides which files another instance may copy
PATCH  /api/federation/repo-access/{grant_id}                                     never  # decides for how long another instance may copy
POST   /api/federation/repo-access/{grant_id}/revoke                              P6  # narrows: ends one peer's access to a repository
GET    /api/federation/remote-repos                                               P6  # read: repositories peers give this instance
GET    /api/federation/remote-repos/{peer_id}/{repo_id}                           P6  # read: one of them and its items
GET    /api/federation/remote-repos/{peer_id}/{repo_id}/items/{item_id}           P6  # read: one item, its copy here (#2709 deep link)
POST   /api/federation/remote-repos/{peer_id}/{repo_id}/items/{item_id}/open      never  # downloads another operator's files here
GET    /api/federation/remote-repos/{peer_id}/{repo_id}/offers                    P6  # read: this instance's additions to it
POST   /api/federation/remote-repos/{peer_id}/{repo_id}/offers                    never  # sends this instance's files to another operator's repository
WS     /ws/fed                                                                    n/a  # another instance's channel; Noise-authenticated, never a browser's
WS     /ws/agent-accounts/{engine}/{account}/signin                                never  # interactive vendor login (#1820)
GET    /api/voice/settings                                                        never  # speech endpoints + tokens decide where call audio goes (voice-calls.md)
POST   /api/voice/settings                                                        never  # same: credentials and destinations
POST   /api/voice/test                                                            never  # tests a draft speech endpoint with a token
POST   /api/voice/voices                                                          never  # reads a draft speech endpoint's lists
POST   /api/voice/preview                                                         n/a  # a fixed line the operator listens to
GET    /api/voice/capabilities                                                    n/a  # whether a call can start: calling HQ is HQ
GET    /api/voice/callbacks                                                       n/a  # a session's "call me back" (#2341): the pane's banner
DELETE /api/voice/callbacks/{cb_id}                                               n/a  # Cancel on the pane: the Commander's own tap
POST   /api/voice/calls                                                           n/a  # calling HQ is HQ (#1397)
DELETE /api/voice/calls/{call_id}                                                 n/a  # hanging up on HQ
GET    /api/voice/local                                                           never  # the local speech server's status (#1625)
POST   /api/voice/local/use                                                       never  # points call audio at a server and stores its token
WS     /ws/voice/{call_id}                                                        n/a  # the call itself: speech for HQ's own turns
GET    /api/webhooks                                                              P7  # read the webhook list (#2221; HQ drafts automations in P4 of #2221)
POST   /api/webhooks                                                              never  # a credential, shown once (#2221)
GET    /api/webhooks/{wid}                                                        P7  # read one webhook, its field names and types (#2221)
PATCH  /api/webhooks/{wid}                                                        P7  # rename (#2221)
DELETE /api/webhooks/{wid}                                                        P7  # delete an unused webhook (#2221)
POST   /api/webhooks/{wid}/rotate                                                 never  # a credential, shown once (#2221)
GET    /api/workflows                                                             #2603  # workflows (#2604): install records, the page's own; after a setup HQ works on the automation (#2731)
POST   /api/workflows                                                             have  # propose_workflow: the card's tap, with the preview's bound_digest (#2731)
GET    /api/workflows/definitions                                                 have  # list_workflows (#2731)
POST   /api/workflows/preview                                                     have  # staging a gallery card; list_workflows reads a mission item's projects from it: writes nothing
GET    /api/workflows/{wid}                                                       #2603
PATCH  /api/workflows/{wid}                                                       #2603
DELETE /api/workflows/{wid}                                                       #2603
POST   /api/workflows/{wid}/confirm                                               #2603
POST   /api/workflows/{wid}/continue                                              #2603
POST   /api/workflows/{wid}/pause                                                 #2603
POST   /api/workflows/{wid}/preview                                               #2603
POST   /api/workflows/{wid}/resume                                                #2603
POST   /api/workflows/{wid}/run                                                   #2603
POST   /api/workflows/{wid}/template                                              #2603
POST   /api/workflows/{wid}/template/preview                                      #2603
```

## Prefs map (`POST /api/prefs`)

```hq-prefs
accent                          P2
agent_defaults                  nested
agent_defaults.default_engine   P2
agent_defaults.bypass           P2  # off only; turning it on is never
agent_defaults.models           P2
agent_defaults.session_defaults P2
ai_review                       nested
ai_review.api_key               never  # credential
ai_review.base_url              never  # decides where HQ's own requests go
ai_review.enabled               P2
ai_review.interval_minutes      P2
ai_review.max_input_chars       P2
ai_review.model                 P2  # from the server's own model list only
ai_review.model_mode            P2  # Auto or specific
ai_review.prompt                never  # prompt text (legacy field; prompts are never)
ai_review.provider              never  # decides who receives session content (`ai-providers.md`)
ai_review.request_timeout       P2
ai_review.thinking              P2
analytics_consent               never  # consent is the operator's own act
api_look                        P2
auto_sort                       P2
brand_wizard_seen               n/a  # "Make it yours" acknowledged (#2636), an onboarding flag
clusters                        P2  # session clusters on/off, the agent tool, the interval; both directions (#1997)
compose_default                 P2
default_project                 n/a  # legacy onboarding prefill
default_project_id              P1
folder_exclusions               P2  # folders on the card
forge                           nested
forge.base_url                  never  # credential surface
forge.enabled                   never  # credential surface
forge.kind                      never  # credential surface
forge.owner                     never  # credential surface
forge.token                     never  # credential
hq_contact                      P2
hq_models                       P2  # typed/mission conversation model and thinking (#2040); model from the server's list
hq_reports                      P2  # off only; turning it on is never (#1882)
hq_route                        P2  # question routing (#2028): on/off, model from the server's list, thinking
mission_checks                  never  # which connector's credential mission checks read through (#2534)
model_grades                    P2  # which grade a model is; specialists derive theirs from it
onboarded                       n/a  # onboarding flag
operator_name                   n/a  # a name the operator types in Settings › Profile (#1942)
overview_expanded               n/a  # map cluster layout state
pool_max_instances              P2  # how many specialist instances may run at once
pool_reserved_automations       P2  # pool slots kept for automation steps (#2422), 1…the limit
project_names                   P2
project_roots                   P2  # folders on the card
projects_hidden                 P2
projects_included               P2
projects_mode                   P2
pulse                           P2
session_list_order              P2
session_review                  P2
term_font_family                P2
term_font_size                  P2
term_scheme                     P2
theme                           P2
ui_language                     P2
ui_language_effective           n/a  # the browser reports the language `auto` resolved to (#2614)
whats_new_seen                  n/a  # onboarding flag
```
