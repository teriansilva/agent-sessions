# Session handling — the rock-solid contract

The #1 invariant of agent-sessions, enforced in code **and** locked by tests:

> **One session id ⇒ at most one running agent ⇒ exactly one writer of that
> session's on-disk history.** Ever. Across reconnects, app restarts, deploys,
> multiple browser tabs, and even multiple app instances (prod + staging) that
> share the same filesystem.

This document is the spec the implementation and its test suite must satisfy
(#64 Phase 0). It exists because we hit every one of these failure modes with
the ttyd+Zellij + ws-bridge stack: a session resumed in prod **and** staging at
once, two agents writing the same `~/.claude` JSONL, "the agent doesn't
remember what we did," and duplicate rows.

## Identity

- A session's identity is `key = "{engine}:{native_id}"` (e.g. `claude:<uuid>`,
  `opencode:<ses_…>`). This is the URL (`/s/:engine/:id`), the socket name, and
  the lock name — one string, everywhere. No mutable label (the Zellij tab-label
  failure mode) is ever the identity.

## opencode new-session: placeholder→real alias (#127)

Claude/gemini accept `--session-id <id>`, so the bridge mints the id up front and
keys the socket/lock/buffer/metadata by it before launch. **opencode can't pin a
new-session id** (`opencode --session` only *continues*; there is no
create-returning-id). So opencode new-session uses **launch-then-reconcile** with a
stable alias layer — never a physical rename of a live dtach socket:

1. **Placeholder.** The client mints `new-<uuid>` and opens
   `/s/<engine>/new-<uuid>?new=1&cwd=…`. `new=1` is required to **launch** a fresh
   placeholder master; reloading `/s/<engine>/new-<uuid>` without `new=1` is
   **ATTACH-only** while the placeholder master is live (authorized against its
   persisted private pre-launch `cwd` under `ptybridge.runtime_dir()/placeholders/`)
   and resolves forward through `metadata.load_aliases()` once adopted (#2097). A reload
   without `new=1` when no master is live and no alias exists is refused `4404` and
   never spawns a fresh agent. A reconnect that still carries `new=1` (a still-open tab
   whose frozen URL keeps it) is held to the same rule once adoption is recorded: the
   placeholder resolves forward and the adopted session is resumed or attached, never
   launched fresh (#2087). The socket, lock, buffer, and metadata are all keyed by
   this placeholder — it is the **physical key**.
2. **Snapshot + launch.** Before launch the route snapshots the set of ids in that `cwd`
   from the engine's store (read-only) and persists `{cwd, snapshot}` in the private
   launch context file (`0600`). It launches the agent under the placeholder dtach
   socket.
3. **Reconcile (alias).** A single server-owned coroutine per `phys_key` polls the
   engine's store (read-only) for an id in that `cwd` not in the snapshot:
   - **exactly one new id** → ours: persist `<engine>:new-<uuid> → <engine>:<real_id>` in
     the metadata sidecar (`admission.publish_alias`), remove the placeholder launch
     context, then broadcast `{"t":"id","sid":…}` to all subscribed viewers.
   - **≥2 new ids** (two same-cwd launches in the window) → **ambiguous**: do **not**
     guess (never attach to the wrong session); mark `reconcile_stopped=True` in the
     launch context (preserving `cwd` for `ATTACH` scope checks) and keep serving under
     the placeholder.
   - **none yet** (e.g. `codex`, `antigravity`, `opencode` may not write the row until
     the first user turn, even many minutes after TUI launch) → keep polling (`0.5 s`
     for the first 120 polls, then `2.0 s` backoff) for as long as the placeholder
     `dtach` master remains alive (`ptybridge.session_exists`), stopping only once
     adopted, ambiguous, permanently refused, or the master exits (#2097).
4. **Resolve through the alias EVERYWHERE.** The stored map is `placeholder → real`. The
   live resources are under the **placeholder**, so an attach by the *real* id resolves
   **real → placeholder** (`engines.physical_key`, the inverse of the stored map) before
   any socket / single-writer-lock / scrollback-buffer / metadata derivation. Conversely,
   a reload, deep link or `new=1` reconnect on `/s/<engine>/new-<uuid>` after adoption
   resolves **placeholder → real** (`GET /api/sessions/<engine>:new-<uuid>` returns the
   resolved row with `resolved_from`, and `/ws/term/<engine>:new-<uuid>` resolves the
   logical identity and sends `{"t":"id"}`; with `new=1` the adopted key is then
   resumed/attached — the physical placeholder socket and lock are retained). The
   session list resolves each scanned row's
   metadata via its physical key, so a title set while on the placeholder follows the
   real row — **one row, no placeholder/ghost row** (the #64 failure mode). The
   placeholder is never scanned, so it can't appear as a second row.
5. **Client converge.** On `{"t":"id","sid":"<engine>:<real_id>"}` (or when a reload on
   `/s/<engine>/new-<uuid>` resolves `GET /api/sessions/<engine>:new-<uuid>`) the
   SessionView replaces the URL `/s/<engine>/new-<uuid>` → `/s/<engine>/<real_id>`
   (history replace, no reload) and drops the fresh-launch state, while keeping the
   terminal mounted under its original key — the live socket is preserved (no
   relaunch/flicker). The terminal also drops its frozen `new=1` params, so a later
   reconnect of that tab (e.g. after the agent exits) asks for the placeholder without
   a launch and the server resolves it forward (#2087). A later reload attaches by the
   real id and resolves back to the placeholder socket via the persisted alias.
6. **Restart survival.** The alias lives in the on-disk sidecar, the pre-adoption
   `{cwd, snapshot}` lives in `ptybridge.runtime_dir()/placeholders/`, and the dtach
   socket/lock stay under the placeholder for the master's lifetime. After an app restart
   before adoption, a viewer reattaching to `/s/<engine>/new-<uuid>` re-arms
   reconciliation from the persisted snapshot; after adoption, a fresh instance reads the
   alias and still resolves real ↔ placeholder.

## The single-writer lock (the core guarantee)

Resuming/launching a session is gated by an **advisory exclusive file lock**:

- Lock path: `${AGENT_SESSIONS_LOCK_DIR:-~/.agent-sessions/locks}/{sanitized-key}.lock`,
  held for the **lifetime of the agent process** via `fcntl.flock(LOCK_EX|LOCK_NB)`.
- The lock dir is **shared filesystem state**, so the lock is honored by *every*
  app instance on the host — prod and staging cannot both resume `claude:6a73…`.
- Decision (`sessions.open_action`, synchronous so it runs atomically between
  coroutines — two concurrent opens of the same id can't both reach LAUNCH):
  1. Live master at `socket_path(key)` ⇒ **ATTACH** (never relaunch), no lock.
  2. Else `try flock(key, LOCK_EX|LOCK_NB)`:
     - **Acquired** ⇒ sole writer ⇒ **LAUNCH** (re-check the socket between the test
       and the acquire — if a master appeared, release and ATTACH).
     - **Would block** (held by another instance, or by an in-flight launch in ours
       whose connection still holds the fd) ⇒ **BUSY**: do NOT launch a second agent —
       the client retries and attaches once the master is up. The ws path closes **4409**.
- **Lock handoff to the master (the master-lifetime / cross-instance guarantee).** On
  LAUNCH the acquired fd is passed (`pass_fds`) to the spawned `dtach` process, so the
  long-lived `dtach` master inherits it. The launching connection then **closes its own
  fd without `LOCK_UN`** (`SessionLock.transfer`): the flock is held on the shared open
  file description, so it stays held while the master keeps its inherited fd, and the
  kernel releases it only when the **master dies** (the last fd closes). This is what
  makes the guarantee survive an app restart/redeploy/crash, and hold across instances
  even where the `dtach` socket isn't shared. (`LOCK_UN` would release the lock for the
  whole shared description — defeating the handoff — so the transfer path never unlocks;
  `release()` is only for the lost-race path where no master inherited the fd.)
- If a launch fails before a master exists (bad cwd / unresolvable binary), `transfer`
  closes the last fd and the lock frees immediately — no BUSY wedge.

## Socket path length (#2088)

A `{engine}:{id}` whose `dtach` socket path exceeds the kernel's AF_UNIX `sun_path` limit (107
usable bytes on Linux; the field is 108 including the NUL) has no reachable master and cannot be
created. `dtach` may still bind a master the broker can never `connect()` to, so every attach
would read "not alive + lock held" and be answered **BUSY** forever with no visible cause. The
guard (`ptybridge.check_socket_path`) runs before the open-action probes and before every
create/attach argv, measures `os.fsencode(path)` bytes (a non-ASCII runtime dir counts as bytes),
and raises a terminal `SocketPathTooLong` naming the measured length and the limit — never the
path. The terminal route maps it to close code 4500 (non-retryable), and the pane shows the
reason. Shortening the socket *name* (hashed new-only names with a both-names lookup) is a
separate follow-up; live masters are never renamed.

## Attach, never relaunch

- A live session = a `dtach` master at `socket_path(key)` that is **actually
  accepting connections** — file presence alone is not enough (a master that
  crashed without unlinking can leave its `.sock` file behind). `session_exists`
  probes the sock with a non-blocking `connect()` so an orphan is correctly
  classified as not-alive and the open path takes LAUNCH. #165.
- **Mode-explicit dtach (#165):** the server's `open_action` is the sole
  ATTACH-vs-LAUNCH decision; dtach is never allowed to fall back on its own:
  - ATTACH path runs `dtach -a <sock>` (attach-only — fails loud if no master
    is accepting; the client retries through `open_action` rather than the server
    silently spawning a second writer).
  - LAUNCH path holds the fcntl lock, unlinks any orphan `.sock` (`unlink_if_stale`)
    so a stale file from a previous generation can't block `bind()`, then runs
    `dtach -c <sock> <agent>` (create-only — fails loud if a master is somehow
    racing for the path; the lock makes that impossible in practice).
- Multiple viewers (tabs/devices) attaching to one master are fine — they share
  the one agent (one writer). The transport multiplexes output to each viewer.

## Restart / reconnect taxonomy

What survives what — and why:

| Event | Browser WS | dtach master | Agent process | On-disk session | Notes |
|---|---|---|---|---|---|
| Browser tab close / network drop | dies | **alive** | **alive** | unchanged | Server keeps the master + buffer; client reopens with `?have=N` for delta-resume. |
| Browser reload | dies | **alive** | **alive** | unchanged | Same path. URL is bookmarkable identity. |
| `systemctl --user restart agent-sessions` (deploy) | dies | **alive** | **alive** | unchanged | `KillMode=process` on the unit — systemd SIGTERMs only the broker's main PID; dtach + the agent are children, untouched. The new broker re-attaches via `dtach -a <existing sock>`. **No turn loss.** #165. |
| Broker SIGKILL / OOM | dies | **alive** | **alive** | unchanged | Same outcome — children outlive ungraceful broker death too. |
| Agent itself exits (`/quit`, crash, OOM) | gets EOF / "ended" | gone (dtach exits when its child dies) | gone | preserved | Sock is removed by dtach; `session_exists` returns False; next attach for the key takes the LAUNCH path. |
| Host reboot / `systemctl --user daemon-reexec` / user logout | dies | gone | gone | preserved (jsonl on disk) | Unavoidable. On next boot, the session is resumable-from-history only — the in-memory turn state is lost. |

The first four rows are the cases #165 makes survivable. The last row is the only one where context can be lost, and only because the kernel destroyed the whole user-session that owns the processes.

(Slice 2 — separate issue — adds a server-side `SessionStream` registry rebuilt from `/proc` on startup so the broker has rich state for the live agents it rediscovers after a restart, and so headless sessions still update `last_output_at` for the activity indicator. The single-resume invariant in this doc holds for slice 1 alone; the registry is observability + UX on top.)

## Reconnect continuity (delta-resume)

A transient ws drop must be invisible — never blank, never relaunch:

- Per-key durable ring buffer (cap, e.g. 256 KB) **plus a monotonic absolute byte
  counter** (`total`).
- Client tracks the absolute offset it has consumed; on (re)connect it sends
  `?have=<offset>`.
- Server: if `0 < have <= total` and `have` is still within the ring →
  stream **only** `ring[have - (total-len(ring)):]` (the delta) — screen
  continues seamlessly. Else (fresh attach / fell behind the ring) → full replay
  (inline) or a redraw nudge (alt-screen), then a `{"t":"seq","n":total}` control
  frame sets the client's authoritative offset.
- Keepalive ping + capped-backoff reconnect. **Never** clear the terminal on a
  transient drop; **never** relaunch the agent on reconnect.
- A mid-escape-sequence drop reassembles because the xterm parser state persists
  across the reconnect on the same client.

## Terminal I/O under load (#630)

Both the headless reader and the browser bridge wait for PTY readiness on the event loop.
Idle terminals leave the default executor available for transcript rendering. The raw-mode
check runs in a separate two-worker pool because a cancelled attach can leave its running
process scan behind. A viewer awaits each websocket send before reading again. A slow
connection therefore holds at most one live chunk (64 KiB) outside the kernel and websocket
transport.

The master and its duplicates share nonblocking mode. A false wakeup retries the read.
A short write continues with the remaining bytes, and a write that reports `EAGAIN` has
committed no additional bytes. The seed and orchestrator keep their original delivery
deadlines and first-byte checks. The browser rechecks ownership when it resumes. If the
PTY accepts no more bytes for a full heartbeat interval, the bridge detaches that viewer
and leaves the agent running. When a frame cannot finish, even if cancellation arrives
before its first byte, the bridge drops all following frames. A queued Enter must never
submit an incomplete paste. Each readiness callback is removed before the descriptor can
be closed and reused.

See `tests/test_pty_flow_control.py` and `tests/test_pty_write_readiness.py`.

## Lifecycle

- States: `starting → attached → detached → exited`. Detach ≠ kill: closing a
  viewer terminates only that viewer's `dtach` *client*; the master (agent) lives.
- Stale-socket reaping: a socket with no live master is removed before a new
  attach decision.
- Exit: when the agent process exits, the master goes away, the lock releases,
  the socket is cleaned; the session becomes resumable-from-history only.
- Archive reaps the runtime footprint (#523): archiving a session (single
  `POST /api/sessions/{sid}/archive` or bulk `archive-older`) first runs
  `runtime_cleanup.cleanup_runtime` — terminate the master, clear scrollback/VT
  mirror + owner lease, unlink the stale socket under the single-writer lock — so
  a session you're done with stops holding a process / fd / memory. It's
  engine-agnostic (keyed by the physical session key, so it applies to every
  engine that archives) and best-effort (a teardown hiccup never blocks the
  archive). The on-disk transcript is preserved exactly as before, so an
  unarchived session relaunches from history with no loss — archive frees *runtime*
  resources, never history.

## Failure modes this design eliminates

| Failure we hit | Prevented by |
|---|---|
| Same id resumed in prod **and** staging (double JSONL writer) | shared-filesystem `flock` per key |
| Reopen spawns a 2nd `--resume <id>` in a new tab | attach-never-relaunch + lock |
| "Agent doesn't remember what we did" | single writer ⇒ one coherent history |
| Duplicate rows / two agents one session | one master per key, liveness from socket |
| Flicker/blank on network blip | delta-resume + never-blank-on-drop |
| Orphan duplicate clients | detach≠kill + stale reaping |

## Tests that lock the invariant (release gate)

- **Unit:** lock acquire/contend (second acquire blocks → attach path chosen);
  `socket_path` alias resolution; delta-resume slice math (delta / full / fresh /
  fell-behind); stale-socket reaping.
- **Integration:** opening an already-running id attaches and does **not** spawn
  a 2nd process (assert process count == 1 for the key); a second app instance
  pointed at the same lock dir cannot resume a held id.
- **E2E (Playwright):** reconnect after a forced drop continues without blanking;
  refresh/deep-link to `/s/:engine/:id` re-attaches the same agent; new-session
  landing at `/` never auto-resumes.

No release/cutover ships unless all of the above are green.

## Per-tab ownership protocol (#184 slice 3)

A session can be open in more than one browser tab at the same time — for
example, a forgotten tab on the desktop while the user opens the same URL on a
phone. The single-writer invariant on disk is already absolute, but at the
**WebSocket** layer we need to decide which tab's keystrokes the agent sees,
and surface that decision to the other tab so the user isn't typing into the
void.

### Identity

Each browser carries a stable `tr-browser-fp` (128-bit hex, `localStorage`); each
tab gets a fresh `tab_id` (64-bit hex, in-memory). The pair `(fp, tab_id)` is the
**claim key**.

### URL extension

`/ws/term/{key}?have=N&new=…&fp=…&tab=…&force=0|1`

- `fp` + `tab` are sent on every connect. The pre-slice-3 server (and tests)
  ignore them, so the new params are **additive** and don't change behavior for
  clients that send neither.
- `force=1` is sent **only** on a deliberate take-over: the next connect demotes
  the prior owner. A transient reconnect after a drop MUST NOT include `force=1`,
  or it would shut a legitimate prior owner out.

### Server-side claim layer (`SessionRegistry`)

A per-session `Claim` records `(fp, tab_id, last_seen)`. On each WS attach the
registry decides the role:

- **owner**: no prior claim, or the prior claim matches `(fp, tab_id)`, or the
  prior claim's `last_seen` is older than the 5-second lease, or `force=1`.
- **secondary**: a fresh claim for a different `(fp, tab_id)` exists.

A force takeover sets the prior `Claim.demoted` event so the prior owner's WS
bridge can flip itself into read-only mode without tearing the WS down.

### Server-side input gate

The WS bridge (`webterm.run`) accepts a `read_only_gate: asyncio.Event`. When the
gate is set — at connect for secondaries, or mid-session when the owner is
demoted — `pump_in` silently drops `i` / `r` / raw-byte frames. The server gate
is the source of truth: a misbehaving secondary client cannot write to the
agent regardless of what it sends.

### Control frames

- `{"t":"role","role":"owner"}` — server tells the client "you hold the role."
  Sent once at connect; sent again if the role flips.
- `{"t":"role","role":"secondary"}` — client renders the read-only banner with
  a Take-over button.

### Take-over flow

1. Secondary tab sees `{"t":"role","role":"secondary"}` → banner renders.
2. User clicks **Take over** → React tears down the current `TermSocket` and
   reconnects with `?force=1`.
3. Server's `claim(force=True)` demotes the prior owner; that bridge gets
   `claim.demoted.is_set()`, flips its `read_only_gate`, sends
   `{"t":"role","role":"secondary"}` to its own client → that tab now sees the
   banner.

### Backward compatibility

A client sending neither `fp` nor `tab` (e.g. an older `web/dist`) goes straight
to the legacy owner path — no claim recorded, no role frame; the server doesn't
gate input. New clients always send the pair.

### Cross-instance take-over + read-only fallback (#293 / #434)

`AGENT_SESSIONS_TAKEOVER` (default **OFF**, experimental / staging-only — never
seeded by the installer) swaps the in-memory `SessionRegistry` claim above for an
on-disk **owner file** next to the dtach socket (`owner.py`), so two app processes
that share `AGENT_SESSIONS_RUNTIME_DIR` (prod + staging) arbitrate one writer
correctly — an in-process table can't.

**The read-only pivot.** #293 originally made a non-owner **inert**: it received a
`gate` frame and *no* PTY stream, and had to `force=1` to see anything. In practice
that meant every second tab / device showed a blank live screen (the flag leaked
into prod and produced exactly that — #434). It now mirrors the #184 path instead:

- A non-owner **streams read-only** behind the same `secondary` banner — input
  **and** resize gated server-side via `webterm.run`'s `read_only_gate`, so only the
  owner ever drives the pty geometry (the single-writer / no-cross-width-garble
  guarantee `#293` was built for is preserved). It is read-only, never blank.
- The `secondary` role frame carries a `holder` (`{label, since}`) naming the active
  viewer for the banner.
- A demoted owner is flipped to read-only **in place**: the per-owner demotion guard
  (`_demotion_guard`, polling `owner.heartbeat` every `_HEARTBEAT_S`) sets the gate
  and sends a fresh `secondary` frame **without** dropping the stream.
- Same-fingerprint multi-tab no longer storms: a second tab of the same browser
  lands `passive` and a passive claim never writes the owner record, so the owner's
  lease keeps beating — no claim/demote war.

The old `gate` control frame and its client `GateOverlay` are retired; both the
in-memory and on-disk paths now speak only `role`.

### Tests that lock this surface

- Unit on `browserFp.ts` (mint + persist + idempotent + localStorage-failure
  fallback + per-tab id distinct).
- Unit on `SessionRegistry.claim` / `refresh` / `release` (owner vs secondary,
  force takeover, stale lease, heartbeat, legacy attach).
- Vitest on `Terminal`: fp + tab in URL on every connect; banner appears on
  secondary; Take-over reconnects with `force=1` exactly once.

## Per-session systemd scopes (#346 Phase B)

Session masters used to spawn as direct broker children, so every agent process
tree shared `agent-sessions.service`'s cgroup — one runaway session's OOM kill
failed the whole unit (pre-Phase-A `OOMPolicy` default) and every session drew
from one `TasksMax` budget. On LAUNCH the built dtach argv is now wrapped by
`scopedspawn.wrap()`:

```
systemd-run --user --scope --collect --quiet \
  --unit as-<engine>-<sid8>-<nonce>.scope \
  -p TasksMax=4096 … -- dtach -c <sock> -z -E -r winch <agent argv…>
```

- `--scope` fork/execs the payload in-process, so the PTY wiring, the
  controlling tty (`start_new_session`) and the single-writer lock fd
  (`pass_fds`) pass through unchanged — pinned by an integration test that
  asserts the flock survives into the payload on hosts with a user manager.
- `--collect` GCs the scope when its last process exits; the random nonce in
  the unit name means kill → instant relaunch never collides with a
  not-yet-collected predecessor.
- Only LAUNCH is scoped. Viewer attaches (`dtach -a`) and headless
  `SessionStream` readers stay in the broker cgroup — they die with their
  websocket and would add a systemd round-trip per reconnect.
- The reaper (#279) is unaffected: it finds masters by `/proc` cmdline scan and
  signals by process group, both cgroup-agnostic.

### Configuration

| Env | Default | Meaning |
|---|---|---|
| `AGENT_SESSIONS_SESSION_SCOPES` | `1` | `0` disables scoping entirely (logged once as *disabled (config)*). |
| `AGENT_SESSIONS_SCOPE_PROPERTIES` | `TasksMax=4096` | Legacy space-separated systemd properties. Valid non-task properties are retained; missing/invalid TasksMax gets the finite default. A saved console task limit wins over the legacy task property. |
| `AGENT_SESSIONS_SYSTEMD_RUN_BIN` | `systemd-run` | Override for tests/unusual installs. |

Settings → Resources exposes the API session memory limit (default **8 GiB**, range **1–1024**),
shared by the agent and its tools. Reaching it stops the whole worker generation. Advanced
controls expose console tasks (**4096**), API worker tasks (**4096**), and background library
threads (**8**). Task values accept 256–16384; library threads accept 1–64.
**Saving affects new launches only**, never attaches or running worker generations.
Usage observations remain available through the diagnostic API, rather than in Settings.

Before a console task value is saved, a valid legacy `TasksMax` remains effective, including
percentages and `infinity`; the UI labels it as an environment override. Saving explicitly
replaces that override for future launches. Other valid properties, such as `MemoryHigh=8G`,
remain intact. An environment string without TasksMax now receives the finite 4096 default.
Malformed tokens/task values are ignored and the Settings screen reports a notice. The installer
preserves existing env keys across upgrades.

The fixed `OPENBLAS_NUM_THREADS`, `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `RAYON_NUM_THREADS` and
`TOKIO_WORKER_THREADS` defaults are applied only when the launch environment has no explicit
value. Native workers freeze the same fixed-name environment in their private generation config;
no other host variable gains access to the native child. A child may change its library defaults:
the task cgroup, where available, is the actual resource boundary.

#### Why the recommended task budget is 4096 (#1362)

The previous 2048 ceiling was exhausted by a shared coding daemon, connectors and builds inside
one console scope. 4096 gives development work more headroom, while bounded library pools avoid
reserving one worker per host CPU. It is a per-process-group budget, not a cap on saved sessions
or a guarantee of one group per conversation. Parent cgroup budgets remain independent shared
constraints. The previous 512 ceiling had already caused real-session exhaustion (#785).

Read-only diagnostics inspect known local console scopes and API worker services, including
ancestor task limits. Missing counters remain unknown. Warnings start at 80%, critical pressure
at 95%; denial counts are cumulative for the current group lifetime. The bounded collector
never spawns a process, scans transcripts, resizes groups or cleans up sessions. Console scoping
keeps its existing unavailable/disabled fallback; native worker containment still fails closed.
See [the resource policy invariant](invariants/resource-limits.md).

**A scope bounds resources, not signals — and that hole is still open.** In one observed outage a
process inside a session scope sent `SIGINT` to the `systemd --user` manager; systemd reads that
as "end this session", activated `exit.target`, and took down **every** user unit on the host for
5h45m. A cgroup does not stop this: session processes run as the same UID as the broker and the
user manager, so signalling them is permitted. Closing it needs a real isolation boundary — a
private PID namespace (`PrivatePIDs=`, systemd ≥ 256) or a dedicated UID for session scopes — and
neither is implemented yet.

Until then, operators running the broker under a systemd **user** manager should make the manager
survive that class of accident:

```sh
sudo systemctl edit user@$(id -u).service     # [Service] \n Restart=always
```

`Linger=yes` alone does **not** help: linger keeps the manager alive across logout, but an
explicit `exit.target` stops it, and nothing restarts it until the next login.

### Fallback ladder (self-hosted installs, non-systemd hosts)

A session is never refused because isolation is unavailable:

1. Flag off → plain spawn, one-shot `disabled (config)` log line.
2. `systemd-run --user` probe fails (no binary, no user manager, no DBus) →
   plain spawn, one-shot `unavailable (probe)` warning; the failed probe is
   re-tried after a cooldown so a transiently broken user manager recovers.
3. A scope creation that fails at spawn time exits immediately → the websocket
   closes `4502` (retryable, Phase A) and the next attempt re-runs the ladder.

Existing masters keep running in whatever cgroup they were born in; the scope
applies from each session's next launch. No migration is needed.

## The cross-process authorization fence (#887)

The single-writer lock above answers "who may write to this pty". A second question sits
underneath it: **is the authorization behind this particular write still true at the moment the
byte goes out?** Those are different, and the gap between them is small but real.

`session_input`'s write fence closes it within one process. Every path that can withdraw an
authorization — a viewer attaching, an orchestrator policy change, a mission detaching a session,
an objective being dropped, waived or stood down — commits while holding the registry lock, and
the writer holds that same lock across its verification and its first byte. So the two are ordered:
a withdrawal either lands before the check, or waits and lands after the write.

That is the whole of what a `threading.Lock` can do, and this app supports **several instances over
one store**. A sibling instance never takes this interpreter's lock, so it could commit a
withdrawal in exactly that window and the check — which happened microseconds earlier — still read
equal. Making the check read the *shared* store does not fix it: reading and comparing is not
mutual exclusion, so the sibling can always land between the read and the write, however late the
read happens.

So there is one more fence, in `authfence.py`: a single `flock` file in the shared session-lock
directory, taken by both sides.

- **The mutation side** takes it inside `session_input.sessions_transaction`, which the mission
  routes commit within.
- **The writer** takes it around the shared-store re-read and the first chunk only — and only once
  the fd is already writable, so what it covers is a store read plus one non-blocking write rather
  than a wait on a full terminal.

**Authorization commits at byte one.** Once the first chunk is written the delivery is irrevocable;
later chunks complete an already-started write and are not re-authorized. A half-delivered
instruction is worse for the operator than a whole one, and a pty offers no way to un-write. The
guarantee is "no byte reaches the pty under a withdrawn authorization", never "every `os.write`
stays authorized".

**Bounded and fail-closed.** Acquisition has a contention budget (`CONTENTION_BUDGET_S`); expiry is
a refusal the caller settles and the orchestrator re-proposes, never an unbounded wait — a stuck
sibling must not become a hung delivery here. On the mutation side the trade runs the other way:
a busy fence logs and proceeds, because refusing an operator's detach because a delivery elsewhere
is slow would be the wrong answer.

**Crash release is the kernel's.** `flock` drops when the fd closes, including on death by signal,
so a crash while holding the fence cannot wedge the fleet. Asserted by a test, not assumed.

**Lock order**, one-way by construction:

    session_input._lock  →  authfence  →  session_input._screen_lock

Measured cost of the uncontended path — every delivery on a single-instance install — is **~0.08 ms
per acquire/release**, asserted by `tests/test_authfence.py`. The ordering itself is proved with two
real processes writing to a real pty, asserting that **zero bytes** reach the terminal when a
sibling withdraws authority in the window.
