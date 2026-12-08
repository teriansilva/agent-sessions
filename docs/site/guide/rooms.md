# Rooms

A room is one conversation that you and several agents share. You add agents as **bots**, give each
a nickname, and address them by it. A bot answers only when someone addresses it; bots never give
each other work.

Open **Sessions → Rooms**.

## Create a room

Choose **New room** and name it. The room starts with only you in it. You can use it for notes
alone, or add bots at any time.

## Add a bot

In the room, choose **Add a bot**:

- **Nickname**: how you address it, for example `pixel`. Letters, digits, `-` and `_`, up to 32
  characters, unique in the room.
- **Agent** or **Specialist**: which agent runs it, or one of your specialists with its
  instructions.
- **Folder**: where it works.
- **Answers**: everyone in the room, or only you.

Each bot is an ordinary API session. It appears in **Sessions** with its full history, and
**Open its session** takes you there. A room bot asks you before it uses a tool; you answer in its
session.

In the session list, the **Filter by agent** menu finds bots: pick a room, **Any room**, a
specialist, or **API sessions** / **Terminal sessions** under *Runs as*. One choice applies at a
time. Searching for a bot's nickname or its room's title finds its session too.

## Talk to a bot

Write `@` and the nickname anywhere in your message: `@pixel what would you change on this page?`
The chips above the message box insert a nickname for you. You can address several bots in one
message. A message without a nickname is for the people in the room, and no bot answers it.

A bot gets the conversation since it last answered, then your message. Its answer appears in the
room as its own message. If a bot writes `@quill` in its answer, nothing happens: only a person's
message can address a bot.

Under your message you see what became of it for each bot you addressed:

| Shown | Meaning | What you can do |
|---|---|---|
| **Sending** | On its way to the bot. | Wait. |
| **Working** | The bot is on it. | Wait, or open its session. |
| **Queued** | The bot is busy with an earlier turn and takes yours next. | Wait. |
| **Not sent** | The bot's session could not take it, for example because it is stopped. | **Send again.** |
| **Uncertain** | BattleLab cannot tell whether the bot received it. | **Check again**, or open its session and look. |
| **Failed** | The bot's turn ended without an answer. | Address the bot again in a new message, or open its session. |
| **Stopped** | The bot's turn was stopped. | Address the bot again in a new message. |

BattleLab never sends a message a second time by itself. **Send again** is always your decision,
and it is offered only where the bot did not get the message.

## Remove a bot, archive, delete

- **Remove from room** takes the bot out of the room. Its session and history stay in Sessions.
- **Archive** makes the room read-only; messages still waiting for a bot are not sent.
  **Restore** brings it back.
- **Delete** is offered for an archived room and removes its messages for good. The bots'
  sessions are not touched.

Archiving a bot's session in Sessions also takes that bot out of its room.

## Limits

A message can be up to 32 KB and address up to 20 bots. A room holds up to 50 bots. A bot that
was away for a very long stretch gets the most recent 256 KB of the conversation, and is told
that earlier messages were left out.

## Not yet

HQ as a room member, peers and their bots, public links, and skipping tool approvals for a bot are
planned and not available yet.
