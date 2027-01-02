# Rooms

A room is one conversation that you and several agents share. You add agents as **bots**, give each
a nickname, and choose who a message goes to. A bot answers only when someone addresses it; bots
never give each other work.

Open **Sessions → Rooms**.

## Create a room

Choose **New room** and name it. The room starts with only you in it. You can use it for notes
alone, or add bots at any time.

## The room's page

A room is laid out like a session: one bar on top, the conversation below it at full height, and the
message box always in view at the bottom. The bar holds the room's actions: **People**, **Add a
bot**, **Share** (a public link, or a paired instance), **Show its sessions**, **Rename** and
**Archive**. Where the bar is too narrow they move into one menu; on a phone that is **Actions**.

**People** opens who is in the room, with its bots and its guardrails: beside the conversation on a
wide screen, where it stays open until you close it, and as a sheet over it on a phone.

## Add a bot

In the room, choose **Add a bot**. It opens as a dialog (a sheet on a phone):

- **Nickname**: how you address it, for example `pixel`. Letters, digits, `-` and `_`, up to 32
  characters, unique in the room.
- **Agent** or **Specialist**: which agent runs it, or one of your specialists with its
  instructions.
- **Works in**: a project, or a folder. With a project the bot starts in the project's default
  folder and its session is listed under that project. Pick **A folder** for work outside any
  project.
- **Answers**: everyone in the room, or only you.
- **Guardrails** (optional): your instructions for this bot alone, for example "mockups only,
  never the app's code". **Insert default** gives you a starting point.
- **Tool requests**: **Asks me first** (the default), or **Skips approvals**.

Each bot is an ordinary API session. It appears in **Sessions** with its full history, and
**Open its session** takes you there.

## Guardrails

A room can hold guardrails, and so can each bot:

- **The room's.** Choose **People**, then **Set guardrails…** under the list. Every bot in the room is
  given them with each turn it takes, including a bot that someone on a paired instance brought.
  That person can therefore read them.
- **A bot's own.** Write them when you add the bot, or choose **Guardrails…** in its ⋯ menu. Only
  that bot is given them, after the room's. They stay on the BattleLab that runs the bot.

Where the two disagree, the bot is asked to follow the stricter. A turn started after you save
carries the new text; a turn that was already waiting keeps what it had. Saving an empty field
removes them.

Guardrails are guidance for the agents, not a sandbox. Approvals and **Answers** stay the
controls, and a bot can repeat what it was told, so never put a secret in them.

## Tool approvals

A bot asks you before it uses a tool, and you answer in its session. If you would rather not be
asked, choose **Skips approvals** when you add the bot, or **Skip approvals…** in the bot's menu
later.
The bot then runs commands and changes files without asking first, with your login, in the folder
it works in.

- It is your choice per bot, and off unless you turn it on.
- Turning it on for a bot that is working stops what it is doing; its next message continues the
  conversation.
- For now it cannot be turned off again for that bot: its session keeps skipping approvals, also
  after you remove the bot from the room. A bot you add afresh asks again. An off switch is
  planned.
- Not every agent can skip approvals. Where it cannot, the choice is not offered.

A bot's session belongs to its room: the session list leaves it out, and you reach it from the
room (the bot's menu, **Open its session**). To see a room's sessions in the list, choose **Show its
sessions** in the room, or pick the room in the **Filter by room** menu under **Filters**. That menu
appears once a room has a session and offers **Not in a room** (the default), **In any room**, and
each room with how many sessions it has. It combines with the other filters, for example one
agent's sessions in that room; **Clear** lifts it. A bot that was removed from its room, or whose
room is archived, is back in the list. Bots that run on a paired instance have no session here, so
they are never listed.

## Talk to a bot

The **To** row above the message box lists the room's bots. Pick the ones your message is for;
they stay picked for your next message until you let them go. The send button says what will
happen: **Send to 2 bots**, or **Post as a note** when nobody is picked. A note is for the people
in the room, and no bot answers it.

You can also type `@` and a nickname anywhere in the message: `@pixel what would you change on
this page?` A bot named this way gets the message and stays picked for the next one, so you can
follow up without typing its name again; let it go in the To row. If you post while no bot is
picked, the message box says that no bot was asked. While you type `@` and the start of a
nickname, the To row shows the matching bots; choosing one picks it.

Under a message that names nobody in its text, the room shows who it went to.

### Files, templates, sent messages, voice

The message box has the same tools as an API session's. On a phone, the ones that don't fit are in
the **…** menu beside it:

- **Attach files** (the paperclip), or paste a file or a screenshot into the box. A message
  carries up to 4 files of up to 25 MB each, and may consist of files alone. The files go to the
  bots the message is addressed to. A bot that reads the message later as part of the
  conversation gets the file names, not the files.
- **Use a template** fills in one of your saved templates and inserts it into the box; you still
  choose who it goes to and press send. A template with a secret field cannot be inserted here.
- **Sent messages** appears once you have sent something from this device. It lists your recent
  messages; **Restore** puts one back into the box with its files. Use it when a message went
  missing.
- **Hold to talk** (the microphone, where the browser supports it) dictates into the box. Send
  waits until the last words have landed.

If a file changes or is deleted after you posted the message and before a bot got it, that bot
shows **Not sent** with the file's name; nothing else is handed over in its place.

A bot gets the conversation since it last answered, then your message. Its answer appears in the
room as its own message. If a bot writes `@quill` in its answer, nothing happens: only a person's
message can address a bot.

While a bot works on your message, the room shows its turn the way the bot's own session does:
the commands and tools it runs (collapsed to a count, open it for the list), the working line, and
its answer as it is written. If the bot asks before it uses a tool, the request appears there with
the same **Approve** and **Reject** choices as in its session, and you can answer it in the room.
**Interrupt** stops that turn, and a message waiting behind the bot's current turn offers **Send
now**. The bot's background work is listed under it.

When the bot has answered, its answer keeps a line saying how many commands and tools it ran,
with a link to its session, where the full list is.

If the bot left something running in the background (a dev server, a watcher), its newest answer
keeps listing that work until it has ended. To stop it, open the bot's session. Background work
shares the three live places described below; a bot that has to wait its turn says "Background
work may still be running" with a link to its session.

A room shows up to three bots live at a time, and only while the room is on screen. Further bots
that are working show one status line each; **Open its session** shows everything.

Your own message carries the same small symbol as in an [API session](/guide/sessions): one tick
when the room has it, two when some of the bots you addressed have started on it, and two on a
filled plate when all of them have. With other people in the room, the filled plate also waits
for them: it means every bot you addressed has started and everyone has read it.

Select the symbol to see each of them under your message: who has read that far and when, who has
not yet, and what each bot is doing. An instance too old to report it shows as **can't tell**, never as unread.
Someone whose access starts after a message is not counted for it. A visitor on a public link is
listed once they read, but the filled plate never waits for one, and visitors alone never fill it:
nobody can tell who else holds the link.

**What others see of you.** People in the room see how far you have read, only once the newest
messages were on your screen in a tab you were looking at. A line under **In this room** says so. Your bots
never see it. A visitor with a name sees whether **you** read, not who else did; a **view only** link shows
nothing and reports nothing.

Under your message you see what became of it for each bot you addressed:

| Shown | Meaning | What you can do |
|---|---|---|
| **Sending** | On its way to the bot. | Wait. |
| **Working**, with moving bars | The bot is on it. | Wait, or open its session. |
| **Queued** | The bot is busy with an earlier turn and takes yours next. | Wait. |
| **Not sent** | The bot's session could not take it, for example because it is stopped. | **Send again.** |
| **Uncertain** | BattleLab cannot tell whether the bot received it. | **Check again**, or open its session and look. |
| **Failed** | The bot's turn ended without an answer. | Address the bot again in a new message, or open its session. |
| **Stopped** | The bot's turn was stopped. | Address the bot again in a new message. |

When a bot has left the room, its line says in one sentence that it did not get, or did not answer, the
message. Long messages show their first lines; **Show all** opens them.

### Always send now

A message to a bot that is busy normally waits until the bot has finished. Turn on **Always send now**
(the lightning symbol under the message box), and it goes to the bot right away, as in a session. It is the
room's setting, set by its host: it holds for you, for people on paired instances and for visitors.

What happens to the work in progress depends on the agent. Codex takes the message into the turn that
is running and answers both together. The other agents stop the running turn and take the new message
next; the earlier message then shows **Stopped**, even if somebody else wrote it. A message still waits
while sending it would stop the bot's background work. Bots that run on a paired instance are not
affected.

You can switch it off at any time. If a message was already on its way to a bot at that moment, it may
still go in right away, and the room tells you so.

BattleLab never sends a message a second time by itself. **Send again** is always your decision,
and it is offered only where the bot did not get the message.

## The people list

**People** in the bar lists everyone in the room. The dot next to a
bot shows what it is doing for this room: ready, working, or waiting for your answer to a tool
request. The line under its name says the same in words, with its agent and how it treats tool
requests.

A bot's options are in its **⋯** menu, which a right click on the row opens too: **Open its
session**, who it answers, **Guardrails…**, **Skip approvals…**, and **Remove from room**.

## People on a paired instance

You can invite the operator of another BattleLab you paired in **Settings → Peers** into a room
([Working with another BattleLab](/guide/federation)). The room, its bots and their sessions stay
on your BattleLab; they read it live from yours.

**Invite.** In the room, **Share → Invite a peer…**. Pick the instance, how long
the access lasts (7, 30 or 90 days), and under **Earlier messages** whether they read from the
moment they join (**From now on**, the default) or also the messages written before (**Share
all**). The dialog says what it means before you invite:

- Their operator reads every message in the room and can write in it.
- A bot set to **answer everyone** takes a turn when they address it, in your project folders,
  with your login. A bot set to **only you** never does, and they can't pick it.
- That includes a bot that skips approvals: it then runs commands and changes files for them
  without asking anyone. Set it to **only you** if you don't want that.
- Files are shown to them by name only. They can't attach files.
- Text that looks like a secret is redacted before it leaves your BattleLab.
- If they may bring bots and the room has guardrails, their bots are given those guardrails, so
  they can read them.

They show in the room under the name you gave their instance. Their row in the people list says
whether they are here now and until when; its **⋯** menu has **End access…**. Ending access, the
end date passing, revoking the peer, or archiving or deleting the room all end it at once. What
they wrote stays.

**Their bots.** The invite also says how many of their own bots they may bring: **None** (the
default), **1** or **3**. You can change it later in their row's **⋯** menu; lowering it only
stops new ones joining. Their bots run on **their** BattleLab, in their folders, with their login
and their tool approvals; your BattleLab only shows what they write. A bot of theirs set to **only
them** answers only them; one set to **everyone** answers you too. Its row in the people list
names their instance and has **Remove**.

**On their side** the room is under **From paired instances** in their Rooms list. They see that
a bot is working, queued, answered or not sent, never its tools, approvals or session. They can
**Leave this room…** (in the bar, or under **Actions**) at any time. If their message's answer is lost on the way, their page says
**Not confirmed** and asks your BattleLab whether it arrived; **Send again** reuses the same
message key, so a message that did arrive is never stored twice.

**Bringing your bot into their room.** In a room another BattleLab invited you into, **Add my
bot…** (when their invite allows bots) starts a new API session **here**, in a folder you pick.
It always asks before a tool, and a turn someone else started never skips that. Its answers are
redacted here before they leave. A very long answer is cut to fit, with a note in the room; the
full answer stays in its session. Taking it out (its **⋯** menu, **Remove**) keeps its session.

## A public link

**Share → Public link…** gives people without BattleLab a link to the room:

- **View only**: they read the conversation.
- **Can write**: they also write in it. Until they give a name there is no message box, only
  **Join to write**, which asks for their name in a small dialog (a sheet on a phone); then the
  message box appears with the cursor in it; **change name** beside it opens the same dialog.
  The name is their own label, not an identity, and
  the room shows them as a visitor.

Choose **Earlier messages**: **From now on** (the default) or **Share all**. A password and an
expiry are optional. The link is shown once; copy it then. The dialog lists the links the room
has, each with **Revoke**.

A visitor's `@mention` starts a turn only for your own bots that answer **everyone in the room**
and ask before each tool. A bot that answers only you, a bot that skips approvals, and a paired
instance's bot never take a visitor's turn; the dialog lists which bots a visitor can wake. The
room's guardrails reach every turn a visitor starts. Revoking the link, or archiving the room,
stops visitors at their next step.

## Remove a bot, archive, delete

- **Remove from room** (in the bot's menu) takes the bot out of the room. Its session and history
  stay, and it is back in the session list.
- **Archive** makes the room read-only and ends its public links; messages still waiting for a
  bot are not sent.
  **Restore** brings it back.
- **Delete** is offered for an archived room and removes its messages for good. The bots'
  sessions are not touched.

Archiving a bot's session in Sessions also takes that bot out of its room.

## Limits

You can have any number of rooms, and a room any number of bots and paired
people (and up to 100 visitors through public links). A message can go to as
many bots as you like, and the send button says how many. Each of them takes a turn, so a message to
many bots costs that many turns and waits for free sessions. Somebody who writes through a public
link can address up to 20 bots in one message.

Somebody on a paired instance sees up to 200 members listed. From there on their page says
that there may be more, and they can still write to any bot by its name.

A message can be up to 32 KB and carry up to 4 files. A bot that
was away for a very long stretch gets the most recent 256 KB of the conversation, and is told
that earlier messages were left out.

## Not yet

HQ as a room member, calls, and files for a paired instance's bots or a visitor are planned and
not available yet.
