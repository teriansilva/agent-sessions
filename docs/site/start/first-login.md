# First login

## A fresh install forces a password change

The installer writes a random admin password and sets `AGENT_SESSIONS_FORCE_PASSWORD_CHANGE=1`.
Until that change completes, **every `/api/*` route returns 403 "password change required"** — the
app is up, but it holds no data open to a default credential. The SPA routes you to
`/change-password`, whose form takes `current`, `new` and `confirm`.

New passwords must be at least **12 characters**.

::: tip Lost the printed password
`agent-sessions reset-password` on the host sets a new hash directly. With `--prompt` it reads
interactively without echoing; with `--stdin` it reads one line. With neither it generates a
random password and prints it once. Never pass a password as a command-line argument — argv is
readable by other local users.
:::

## First-run setup

After the password change, a fresh install opens **setup**. It has four steps and ends in a
running workflow. Every step can be skipped, and **Skip setup** closes it for good.

Setup opens in your browser's language when BattleLab ships it (English, or **Deutsch**, still in
beta). The language picker beside the first step's title shows the language in force; pick
another there, or later under [Settings → Appearance → Interface](/guide/settings#appearance).

| Step | What it asks |
|---|---|
| **Secure** | Optional two-factor authentication, and the [usage analytics](/guide/settings#usage-analytics) choice. Neither analytics option is picked for you: choose **Share usage analytics** or **Don't share**, or leave both and nothing is sent. |
| **Agents** | Install and sign in to the agent CLIs you use. A workflow needs one agent whose API client is signed in. |
| **AI** | Your own AI endpoint, for HQ, session reviews and auto-sort. A workflow does not need it. |
| **First workflow** | Pick a [workflow](/guide/workflows), answer its questions, read what it will do, and choose **Set up and run now**. Setup closes and the workflow's page shows its first run. |

If something is missing at the last step, it is fixed there. With no signed-in API agent,
**Back to Agents** returns to that step. With no projects folder (a fresh install has none),
**Create ~/BattleLab** makes that folder and sets it as your projects folder (an instance under
another name offers a folder of that name), or **Choose a folder…** takes one you pick. Nothing is created before you press one of them. Once a projects
folder is set, the session list shows sessions from that folder and from your projects; change it
under [HQ → Projects → Folders](/guide/projects).

**Finish without a workflow** ends setup with nothing installed. You can add a workflow later
under **Workflows**.

### More to set up

Setup used to continue with more steps. They each have a page of their own, and the operator
menu (top right) lists them under **More to set up**:

| What | Where |
|---|---|
| The tour | Operator menu → **Intro tour** |
| Your HQ contact | **Settings → HQ** |
| Connecting HQ to your services | **Settings → HQ → Connectors** |
| A project | **HQ → Projects → New project** |
| A session of your own | **Sessions → New session** |
| The session limit for this machine | **Settings → Resources**. BattleLab picks a limit from the machine without being asked. |
| Usage analytics | **Settings → Usage analytics** |

**Run setup again** in that list (and **Re-run full setup** in the tour) opens the four steps
again.

## Two-factor authentication

TOTP 2FA is optional and off until you enroll. `POST /api/2fa/enroll` returns the secret, an
`otpauth://` URI and a set of recovery codes — **shown once**. `POST /api/2fa/confirm` with a
current code turns it on.

Once enabled, `POST /login` no longer mints a session on its own: a correct password issues a
short-lived **pre-auth** cookie, and `POST /login/totp` exchanges a TOTP or recovery code for the
real session cookie. Disabling 2FA or regenerating recovery codes each require a fresh proof — a
current `{code}` or your `{password}` — so a stolen live session cannot quietly turn it off.

If you are locked out, `agent-sessions clear-2fa` on the host removes the secrets file and disables
2FA. It is deliberately host-only: it is the escape hatch, and reaching it means you already have
the access 2FA was protecting.

2FA does not apply under `AGENT_SESSIONS_AUTH_MODE=none`, which has no login step at all.

## What a session cookie is

A signed `itsdangerous` token, `HttpOnly`, `Secure`, `SameSite=Lax`. Every state-changing request
additionally needs the CSRF token bound to that cookie (`X-CSRF-Token`) **and** an `Origin` or
`Referer` equal to `AGENT_SESSIONS_ORIGIN`. Those two are enforced even under `AUTH_MODE=none`.

::: info Verified against
Commit `218cf3a` — `src/agent_sessions/twofactor.py`; `web/src/routes/Onboarding.tsx`; `web/src/routes/onboardingSteps.ts`; `web/src/components/onboarding/FirstWorkflowStep.tsx`; `docs/reference.md § Auth`; `README.md § Security / trust model`.
:::
