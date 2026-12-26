# Dashboard

The **Dashboard** (`/dashboard`) is a view of HQ: open it from **HQ → Dashboard** in the top bar, or
with **See all** on [HQ's start view](/guide/hq#the-hq-page), which is BattleLab's home. An app you
installed earlier may keep opening here until your browser updates it. The Dashboard shows what your
agents are doing right now, what is running and what needs you, on one page. Its heading greets you by the display name you
set in [Settings → Profile](/guide/settings#profile-profile), or as **Commander** without one.
Beside it are **New**, the page's primary action (a menu with **New session**, **New mission** and
**New project**), and your [primary HQ contact](#your-hq-contact).

Apart from those two, it adds no new actions. Every number is a count of something you can open, and every tile reads on
its own schedule, so one slow or failing read never blanks the rest.

## Getting around on a phone

On a phone (800px wide or less) the top bar is short. From the left:

- **The logo** goes home, to HQ's start view.
- **The list button** opens the session, mission or HQ conversation list, where the page has one.
- **The section button** shows the section you are in (its icon and name, for example
  **SESSIONS ▾**). Tap it to open **Go to**, a sheet listing **HQ**, **Sessions**, **Workflows** and
  **Library**. Tap a section's name to open its main page. The section's other pages are listed
  under it. **Notifications** shows your unread count, and the page you are on is highlighted.
- **HQ's working mark**, **HQ**, the **bell** and **your account** are on the right, each a
  fixed-size icon.

On a narrow phone the section button's name gets shorter. Below 360px only its icon shows. The
icons themselves never change size. A computer shows every section in the top bar, each with its
own menu.

## The start-up sequence

The first time BattleLab opens in a browser tab, a short uplink log runs over it for about a
second: *Uplink // establishing*, then a ✓ line for each of **Host**, **Operator** and
**BattleLab** (the version) as those reads arrive, while the panels power on one after another.
It shows real reads only; one that has not arrived yet has no line, and it never waits for one.
It never blocks: the app is live underneath and any key, click, tap or scroll ends it at once. It
runs once per visit, so reloading or moving between pages in the same tab does not repeat it, and
only in the **Full** motion mode; in Reduced and Off it never runs
([Settings → Appearance](/guide/settings)).

## The strip across the top

Four numbers, each a link to the tile or section it counts:

| Number | Counts |
|---|---|
| **Active agents** | Sessions with a live agent, and how many of them are working, broken down per agent. |
| **Missions** | Missions that are active or waiting for your review. |
| **Needs you** | Sessions no mission holds that are waiting on you, the same list as [Needs you](#needs-you-and-recent-work) below. |
| **Plan quota — lowest left** | The agent plan with the least quota left, and when it resets. Only agents whose plan quota the tile lists count here; see *All agents* in [Settings](/guide/settings). |

A number that could not be read shows **—** and *couldn't read*, never a guess. A count that might be
wrong is worse than no count.

## Tiles

- **Running sessions**: every session with a live agent, working ones marked. The list is loaded on
  demand; the count is always shown.
- **Missions**: active and in-review missions, each linking to its console. With none running, it
  offers to start one.
- **Quota left**: per agent, the plan window nearest its limit and when it resets, with the other
  windows on an *also:* line. For an agent with several accounts this is the account new sessions
  start on, named after the agent; the others are under Settings. Agents that report only token
  counts show *used of limit*. Under each, a **forecast** from the agent's recent
  pace (the readings of the last day): *runs out in ~9h … before the reset* when that pace outruns
  the quota, otherwise where it lands at the reset. It needs a few readings (about half an hour)
  before it says anything. Only quotas that were actually read are listed: an agent with no quota
  and no limit set, one whose quota could not be read for over an hour, and one whose vendor refuses
  the account are left off. They all still appear under *All agents* in
  [Settings](/guide/settings), which is where you set a limit.

The overview cards and the Running sessions, Missions and Quota panels stay visible. Session
history has one **All sessions** link below Needs you, rather than another list of the same sessions.

Sessions refresh every 30 seconds, missions every minute and quota every five minutes. A refresh that
fails keeps the last figures and says so, with a **Retry**.

## Needs you and recent work

The **Needs you** list with its actions (approve, reply, dismiss) is always visible. **Recent work**
is collapsed beneath it: open it to read the recap and choose its time window. The recap is loaded
only when opened. Closing it retires its in-flight read; opening it again shows its last successful
snapshot immediately and refreshes it. A failed read says so; close and reopen to try again.
How the list and recap behave is on the [HQ](/guide/hq) page.

## Your HQ contact

The card beside New shows your primary [HQ contact](/guide/hq#hq-contacts): the looping portrait,
the contact's name and *Primary HQ contact*, with **Open HQ →**. Clicking it opens the
[HQ](/guide/hq) sidebar, the same one the speech-bubble icon beside the notification bell opens
from any page. With **Random**, it is today's contact. On a desktop the card is exactly as wide as
the Plan quota number below it.

With the contact **Off**, the same place holds a placeholder: a silhouette, *No HQ contact* and
*Choose who briefs you*, with **Open HQ →** and **Select contact**, which opens the gallery in
[Settings](/guide/settings).

## Starting work

**New** opens a menu:

| Item | Opens |
|---|---|
| **New session** | The new-session page (`/new`). |
| **New mission** | The new-mission form in [Missions](/guide/missions) (`/mission`). |
| **New project** | The New project wizard (`/projects/new`), which returns to the Dashboard when it finishes. Every project's setup is in [HQ → Projects](/guide/projects#project-administration-hq-projects). |

## On a phone

The Dashboard is one column: the heading and New, your HQ contact as a full-width row under
them, then the overview cards, then Needs you, the collapsed Recent work
control and All sessions link, followed by Running sessions, Missions and Quota.

## The footer readout (every page)

The bar along the bottom of every page shows the host and HQ at a glance, read every 5 seconds
while the tab is visible (a hidden tab reads nothing):

| Readout | Shows |
|---|---|
| **CPU** | The host's processor load. |
| **RAM** | Memory in use, as a percentage and *used / total GB*. |
| **HQ // CTX** | How large HQ's context was on its most recent answer, in tokens. |
| **TODAY** | Every token HQ has used since local midnight. |

Only real numbers: a value the host cannot report shows **—**, and a token count the AI endpoint
did not report exactly is an estimate marked **≈**. If the read fails, the bar says
*TELEMETRY // UNAVAILABLE*. Only token counts are kept for HQ, never what was asked or answered
(see [HQ token use](/guide/hq#hq-token-use)). CPU and RAM carry small pip meters that turn amber
from 75 % and red from 90 %. In the Full motion mode a value that changes flashes briefly; in
Reduced and Off it just changes.

At the right end the bar names the host (`HOST // <name>`) and the version the page is running
(`V` and the number). When the server runs a newer version than the open page, a
**⟳ V… READY — TAP TO RELOAD** button joins them; nothing reloads until you tap it.

On a phone (800 px wide or less) the bar is one line: CPU, RAM and HQ's context. The GB
figures, the RAM pips, TODAY, the host name and the version drop (the version is in Settings →
About), and at 440 px or less the CPU pips go too. The reload button takes a full-width row of its
own.

## What it does not do

- It never starts, stops or changes anything by itself. Opening the page only reads.
- Its last successful reads are retained in memory while you navigate within the app. They are
  never saved to browser storage and do not survive a reload or logout.
- It is not a replacement for [Mission control](/guide/missions), which is still where mission work
  is steered.
