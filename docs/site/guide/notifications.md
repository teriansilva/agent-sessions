# Notifications

The bell tells you when a session wants you. It is a **recent-activity surface, not an archive**:
a bounded ring of at most **200** entries, oldest evicted.

Entries are capped at a 120-character title and a 240-character body — enough to say what happened,
short enough to scan.

## Reading a row

Each row has two lines. The first says what kind of notification it is, how urgent it is, where it
came from, its project and how long ago it arrived. The second is the title and, after it, the
reason, each cut to one line. Tap the second line to open what the row is about; ✕ dismisses it.

The **type** is a word with an icon:

| Type | What it is |
|---|---|
| **Needs you** | A session is waiting on you: a question, a choice, an approval. |
| **Usage limit** | An agent account used up its limit, or is close to it. |
| **Shared** | A paired instance: a suggestion, an access request or a decision waiting on you, or news about a share. |
| **Mission** | A mission asks you to decide, refused a step, or reports on itself. |
| **Automation** | An automation or a workflow failed, paused, stopped, or finished. |
| **HQ** | HQ answered, asked you something, or could not finish. Also a turn HQ started on its own, its daily digest, and HQ pausing itself. |
| **System** | BattleLab itself: an agent update or a catalog alert. |
| **Sent for you** | A message BattleLab sent to a session on its own, under an auto-direction you allowed. |

The **priority** is the coloured bar on the row's left edge, and a word next to the type:

| Priority | Bar | Means |
|---|---|---|
| **Act now** | amber | Something waits on your decision. |
| **Problem** | red | Something failed or is blocked. Nothing waits, but you will want to look. |
| **Info** | grey, no word | For your information. |

BattleLab sets both when it writes the row, from what happened and never from its text. A row
written before BattleLab knew types shows as *System* · *Info*, except the ones it can still tell
apart (a session that needs you, an automation's failure, a mission's question, and the like).

The chips at the top of the bell (**All**, **Act now**, **Problems**, **Info**, each with its
count) show only the rows of one priority. **Mark shown read** and **Clear shown** then act on
those rows only. The bell opens on **All** every time.

## What actually announces

The distinction that matters: not every notification pushes. Only a session that has genuinely
**escalated** — one that is waiting on the operator — announces. Everything else accumulates
quietly in the list.

That restraint is the feature. A notification surface that fires on every state change trains you
to ignore it, at which point it is worse than not having one.

Notifications retire themselves when the thing they were about resolves: entries tied to an action
are cleared once that action reaches a terminal state, so the bell does not keep showing you a
question that has already been answered.

An HQ question you asked is the other thing that announces, once: when it finishes, stops,
fails or ends on a question for you and you have not seen that in its conversation within a few
seconds, the bell gets a row (*HQ answered*, *HQ has a question*, *HQ stopped*, *HQ could not
answer*) with the conversation's name, and a push if you subscribed a device. The push shows
only those fixed words and opens the conversation; the conversation's name and your question
never leave BattleLab in it. **Open** goes to the conversation, and the row is taken back once
you have seen the answer (a notification already shown on a device stays until you dismiss it). See
[HQ](/guide/hq#the-sidebar).

HQ may add **one short line** about a row (or a few rows that happened together), written
afterwards by your HQ contact, with **HQ →** to those events. It never changes the row, its push
or when either arrives: see [HQ → Dispatches](/guide/hq#dispatches). **All notifications →** at the
foot of the bell opens [HQ → Notifications](/guide/hq#notifications), the whole list with HQ's lines
in place and filters for unread, needs you, escalations and automations.

## Where a notification comes from

Every row names its source on its first line, after the type and priority: **Workflow**, **Mission** or **Session** with the
name, and for the rest **Automation**, **HQ**, **Paired instance** or **BattleLab**. BattleLab
decides it from its own records (which automation started the session, which mission holds it),
never from the title and never from anything an agent wrote.

When the source has a page of its own and **Open** goes somewhere else, the source is a link: a
workflow run's session that asks you something opens with **Open**, and its workflow with the
source. A workflow you removed since keeps its name on the row, marked *removed*, without a link.

A push says the same in its second line: `Workflow · Watch a price`, `Mission · Ship the
importer`, or `Session · <project>`. A copy sent to your messenger
([your own Telegram, Matrix or mail](/guide/hq#notifications-to-your-own-telegram-matrix-or-mail)) names it after what happened, for example
`Asks you a question · Workflow Watch a price`. A session is named there by the word *Session*
only: its title is never sent to a messenger. A name that holds one of your stored secrets, or
looks like a credential, is left out everywhere and the kind stays.

## What a workflow tells you

A [workflow](/guide/workflows) speaks through the same bell:

| What happened | Row | Push | Goes away |
|---|---|---|---|
| A run failed | *Workflow failed: name*, with the reason | once per run of failures | when a later run succeeds |
| It paused itself after failed runs in a row | *Workflow paused: name* | once | when a later run succeeds |
| A run was stopped at its time limit | *Workflow run stopped: name* | once, until you dismiss it or a run finishes | when a later run finishes |
| A run finished and reported a result | *Workflow finished: name* | **never** | replaced by the next one |
| Its session needs you | the session's own row, named as the workflow's | as for any session, below | as for any session |

A run that finishes sends no push and does not count toward the bell's badge: the row is there
when you look, and the next finished run replaces it. A workflow that overruns its time limit on
every run tells your device once, not every time. The words in these rows are fixed; what the
agent reported is on the workflow's page, not in the notification.

These notices can also be copied to your messenger: a connection carries **A workflow paused,
was stopped or failed** and **A workflow finished a run** once you tick them, and it can be
limited to chosen workflows and automations. See
[Which, and how many](/guide/hq#notifications-to-your-own-telegram-matrix-or-mail).

A copy goes to one private destination per messenger. The one exception is a Matrix room you
pick and confirm yourself: see [Notifications to a Matrix room](hq.md#notifications-to-a-matrix-room-with-other-people).
A Telegram group or channel and mail to other people's addresses cannot receive copies.

## Sessions that need you

For a session no mission holds, there is exactly **one** notification per time it starts needing
you, an *episode*. It is the same list as [HQ → Needs you](/guide/hq#needs-you): a session that
isn't on that list never notifies. The episode is remembered across restarts, so the same
situation is never announced twice, and clearing the bell doesn't bring it back.

An API session that asks for permission or asks you a question needs you **as soon as it asks**:
it reaches the bell within a few seconds, whether or not a review has looked at it yet. An open
BattleLab tab picks the new row up straight away instead of waiting for its next check.

Your device is told **once per stop**. A session can drop off the Needs you list and come back
with nothing about it changed, for example when a suggested nudge expires and is suggested again.
Its bell row comes back, but nothing is pushed again until the session has done something new or
its agent has filed a new report.

When the session stops needing you (answered in its terminal, its decision settled, dismissed in
Needs you, archived, or taken into a mission), the notification is **taken back**. The bell row goes on
the next check: straight away after a settlement, a dismissal or an archive, otherwise within a
minute. On a device you subscribed, the push is closed the next time BattleLab is open there, or when
the next notification arrives, whichever comes first. A push that arrives late, after its session
already stopped needing you, is checked with BattleLab first and closed straight away without a
sound. If the device can't reach BattleLab at that moment, the push is shown and closed later.
BattleLab never sends a push that only takes something back: browsers penalise pushes that show nothing, and would eventually replace them with
a generic notice of their own. Each episode's push carries its own tag, so taking one back never
closes another, and never closes a mission's own notifications. If the list can't be read, nothing
is taken back: unknown is not "nobody".

**One exception.** When BattleLab can't read which sessions a mission holds, it can't tell whether
a waiting session is yours or a mission's, so it announces it the way mission control does. That
notification's bell row clears when its decision settles, but its device notification isn't taken
back, just like a mission's own. Only that fallback behaves this way.

The row says what kind of stop it is (*Asks you to choose*, *Waiting for your approval*, *Asks you
a question*, *Stopped — take a look*). That text is fixed and never written by a model. Turn the
whole thing off in Settings → Session review → *Notify me when a session needs me*. Doing so takes
back any that are open. Sessions inside a mission are announced by mission control, as before.

## Toasts: what's new while BattleLab is open

A notification that arrives while BattleLab is open shows for a while as a **toast**: a
frosted card in the middle of the window, under the top bar and below a session's own header row,
with a thin line to the bell it belongs to. It has the same first line as its row in the bell: the
type, the priority and the project. Only the card itself takes a click; everything around it stays
usable. After 15 seconds (60 for a decision or anything marked **Act now**) it moves
into the bell, where it stays unread. The line at the card's bottom shows the time left. Hovering or
focusing a toast holds it, and so does a BattleLab tab you aren't looking at; ✕ sends it into the
bell at once, and **Open →** goes to the session. Opening the bell clears every
toast. A toast never marks anything read and never takes the keyboard focus.

- **A decision** carries the session's request on the toast: what the agent wants to do, the folder,
  the risk line, and the one-time choices (**Approve once** / **Deny**, or a single question's
  options). It's the same decision as the one in the session. "Always" grants and "stop the turn"
  are only offered in the session itself, with the full card. The buttons appear once BattleLab
  has checked the request is still open. If someone answered first, the toast says **Already
  answered**. If BattleLab can't tell whether your answer arrived, it says **Outcome unknown — Open to
  check** and never sends it again on its own.
- **A paired instance's session** works the same way, at the **send** level only, through the
  shared session's own answer path.
- **Two at a time** on a computer, one on a phone. Anything more is counted on one last card,
  "3 more in the bell", by priority, with an **Open bell** button.
- **When you open BattleLab**, what arrived while it was closed is **one** card
  ("While you were away: 5 new", counted by priority), never one toast each. This browser remembers which
  notifications it has already shown, so a reload doesn't show them again.

## A paired instance: shares, requests and notes

Sharing sessions with another BattleLab adds a few bell entries on each side: a session was
shared with you or stopped being shared, a decision you may give is waiting, a note arrived,
the other side asks for more access. Each names the other instance and the session's title and
never carries what was written. The full list is in
[Working with another BattleLab](/guide/federation#notifications). Two of them in detail:

### A paired instance suggests a message

When another BattleLab you paired with suggests a message for a session you share with it, the
bell gets one entry and your subscribed devices one push. It names that instance as you named it,
the session and a link. It never contains the suggested message: you read that on the session
itself, where you approve or reject it. The entry goes away once you decide, the other side takes
the suggestion back, or the share ends.

### A paired instance left a share

When an instance you shared a session with leaves that share, the bell gets one entry and your
subscribed devices one push: its name as you named it, and the session's title. The share has
already ended on both instances; you can share the session again. The entry stays until you read
or dismiss it.

## Web push

You can subscribe the browser for push, so an escalation reaches your phone with BattleLab closed.
Subscription endpoints are validated before being accepted — an arbitrary URL cannot be registered
as a push target.

## Keeping the volume down

If you are getting too many, the causes are usually independent of each other and worth separating
rather than guessing between: how wide the detection window is, whether the same condition is being
re-announced, and whether duplicates are collapsing correctly. The stored notification records are
the place to measure that from — they show what actually fired, as opposed to what you remember
firing.

::: tip Deduplication is deliberate about what it keys on
A dedupe key never includes a model-authored field. Model text varies between runs for the same
underlying condition, so keying on it would make two announcements of one event look like two
events — the exact failure the dedupe exists to prevent.
:::

::: info Verified against
#2627 — `notify_source.py § Lookup, DEADLINE_S, safe_name, push_line, copy_label`, `workflows/notices.py`, `notifications.py § add(source), push_body`. Commit `218cf3a` — `src/agent_sessions/notifications.py § NOTIFY_MAX, TITLE_MAX, BODY_MAX, assert_pushable_endpoint, retire_for_actions`; #1086 Phase 4 — `notifications.py § sync_needs_you, KIND_REASON, episode_tag`, `needs_you_notify.py`, `webpush.py § build_payload, CLOSE_MAX`, `web/src/swPush.ts`.
:::
