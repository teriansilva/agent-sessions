# Home Free

Home Free reaches your box from any browser **without** port-forwarding, dynamic DNS, or a VPN —
by streaming it through a relay that cannot read what it forwards.

It is opt-in. Self-hosting behind your own TLS and reverse proxy remains the default, and Home Free
changes the security model in ways worth understanding before you enable it.

## Windows development build

The setup wizard also asks which release channel a new installation follows. See
[Update & rollback](/start/update#on-windows).

In the Windows setup wizard, **Keep off** leaves a new installation local. **Turn on**
starts the relay agent. Use **Run relay check** to check the encrypted connection.
The final screen shows the console key and access password for a new remote login.
Anyone with that login can control the Linux runtime and reach services on your network.

In the app, the header shows the number of connected viewers. Open it to disconnect one
viewer or everyone. The tray menu can also stop remote access or replace the password.
**Show login** asks Windows to verify you first. If verification is unavailable, the
app keeps the password hidden. Use **Exit BattleLab** from the tray to stop the runtime.
Closing the window keeps it running. Startup requires signing in to Windows.

On a PC with little memory, **Settings → System → Resources** recommends two sessions: one is
kept for automations and one is yours. A runtime with less than about 3 GiB of memory can be short
of room even for those, so close other programs or give WSL more memory there.

Use **Settings → Apps → Installed apps → BattleLab → Uninstall** in Windows to
remove the app. Choose **No** at the second prompt to keep the runtime and projects
for a future reinstall. Choosing **Yes** there permanently deletes that distribution.

## How it works

The installer generates two things into `~/.local/share/agent-sessions/homefree/`, mode `0600`:

- a **console name** — a random callsign like `viper-8231`;
- an **access key** — machine-generated, at least 128 bits, never user-chosen and never sent
  anywhere.

It then installs a second user unit, `agent-sessions-homefree.service`. At runtime that agent holds
a single **outbound-only** WebSocket to the relay, registers the console name under a long-term
Ed25519 identity, and redials with exponential backoff when the link drops. **No inbound port is
ever opened.**

To connect you open the public viewer page, enter the console name and access key, and your browser
and the agent run an end-to-end encrypted handshake *through* the relay — X25519 ephemeral keys and
HKDF-SHA256 with the access key as a pre-shared key, then AES-256-GCM transport with
strictly-increasing counters.

The connect page reads in your browser's language when BattleLab ships it (English, or **Deutsch**,
still in beta), not in the language chosen in Settings: it opens before you're signed in. Its words
arrive after the page, so it may read English for a moment. Once you're connected, the app follows
your **Language** setting.

## What the relay can see

Nothing. It forwards opaque binary frames. The access key, your session cookie, terminal traffic
and file contents never exist in plaintext outside your machine and your browser — asserted by a
regression test that searches relayed frames for plaintext and finds ciphertext only.

The design also gives you forward secrecy (ephemeral keys per session) and replay resistance
(out-of-order and replayed frames are dropped).

The tunnel is **not generic**: on the agent side every stream is reverse-proxied to one fixed
target, the box's own loopback app. No path or header a viewer sends can redirect it at other
loopback services.

## What enabling it changes

Three things, and they are the reason this is opt-in:

1. **The app must stay loopback-bound.** Stream mode refuses any other bind.
2. **Local auth is switched off** (`AGENT_SESSIONS_AUTH_MODE=none`) so the **access key becomes the
   single gate**. CSRF and Origin checks stay on.
3. **That key grants full control of the box.** It is the only gate, and BattleLab launches agents
   with permission bypass. Treat it exactly like an SSH private key.

::: warning The access key is the whole security boundary
Anyone with the console name and access key has what an SSH session would give them. Rotate it if
it is ever shared, pasted somewhere it should not be, or typed on a machine you do not trust.
:::

## Pairing with another BattleLab through the relay

An instance that is reachable only through Home Free can still pair with another BattleLab and
share sessions with it. That connection has its own end-to-end encryption between the two
BattleLab processes; the relay and the Home Free agents pass it along unread. See
[How two instances reach each other](/guide/federation#how-two-instances-reach-each-other).

## Artifacts through the relay

On a box reachable only through Home Free, the link to an artifact (in an agent's answer, from HQ,
on a mission's shelf, or from *Copy link*) opens the artifact's page **through the connect page**
(`https://battlelabos.com/connect/library/artifacts/<id>`, or your own `AGENT_SESSIONS_CONNECT_URL`),
never the box's loopback address. After the connect gate you land on that page.

Its preview comes over the relay too: the box folds the artifact's stylesheets, scripts and images
into one document, shown in the same sandbox as always, so the relay still sees nothing. That
covers a static page and its own files; a reference the box cannot fold in (an absolute or external
URL, a module script's own imports, a URL a script builds, a link to another page) is left as
written. Previews are capped at 25 MB. A new browser tab cannot reach the box from the connect page,
so *Open in a new tab* is not offered there: **Share publicly** gives a link that opens anywhere.

## Running your own relay

Nothing here depends on the public instance. `AGENT_SESSIONS_RELAY_URL` and
`AGENT_SESSIONS_CONNECT_URL` point the agent and the viewer page at a relay you run yourself; the
protocol is unchanged.

## Outbound connections

Everything the self-hosted mode makes, plus the one persistent WSS connection to the relay.

::: info Verified against
Commit `218cf3a` — `docs/infrastructure.md § Mode 2 — stream via BattleLab (Home Free)`; `docs/home-free-handshake.md`; `src/agent_sessions/homefree/`.
:::
