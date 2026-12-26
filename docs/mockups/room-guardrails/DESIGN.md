# Room and bot guardrails: design notes

The issue's Architecture section in full. The mockups are the PNGs next to this file.


**Storage** (`rooms.db`, additive columns, default `''`):

- the room’s table gets a `guardrails` column: the room’s guardrails, written by the host when it edits the room;
- the members table gets one too: a local bot’s own, written when the bot is added or edited;
- `remote_bots` gets one: my bot’s own in a room a peer hosts, written when I add or edit that bot.

- **Limits.** Each value is at most **4000** characters, trimmed, with no NUL. They reuse `share_guardrails.normalize`’s rules with a room-specific bound. An empty value means none.

**The turn.** When guardrails exist, `rooms.build_turn` puts one block after the first-turn `room_bot` note and before the room’s context:

```
[Guardrails in this room: <registered room_guardrails note>]
The room's guardrails, set by <the room's host | this instance's operator>:
…
Your own guardrails, from your owner:
…
[End of the guardrails]
```

- **The framing sentence is a registered prompt,** `room_guardrails` (`prompts.effective`), per the prompt-registry invariant. It says three things: these apply to every turn; they steer and enforce nothing; and where the room’s and your own disagree, follow the **stricter**. This is guidance to the model, not a guarantee. The host’s text is labelled as another party’s words that may ask for less, never more; the real controls stay owner-side (the bot asks before every tool, and its owner decides who it answers).
- **Local bots.** The block is built into the dispatch text at send time, inside the same transaction that reads the member row, so the text and its digest stay consistent. Guardrails bind when the turn text is frozen: an edit applies to turns frozen after it, never to one already frozen.
- **Peer bots** (`room_bots.take` on the owner’s side):
  - The owner asks the host for the room’s guardrails with a new verb, **`room.bot_rules`**, before it freezes the turn text, once per page of new work, with the same 20 s deadline as `room.bot_turn`.
  - The host answers from the export projection: redacted with `share_api.redactor()`, fail closed, and authorized like `room.bot_turn`. It answers with the guardrails text, at most 4000 characters.
  - An older host without the verb (an unsupported answer) means the room’s guardrails are unknown. The bot still works, with its own guardrails only, and the owner remembers it per connection. Any other failure (unreachable, malformed, no grant) freezes nothing and takes no turn.
  - The owner never sends its bot’s guardrails anywhere.
- **What leaves the instance:**
  - Room guardrails go to the owners of peer bots in that room. This is disclosed in the field’s hint and in the Invite warning.
  - BattleLab never exports a bot’s own guardrails. The model can still repeat delivered text in an answer, so the hint warns against secrets.
  - `rooms_fed.project` / `shown` keep their field allow-lists, so neither value enters a peer’s room read.

**UI**

- `GuardrailsField` gains `label`, `hint`, `placeholder`, `defaultText`, `max` and `testId` props. Share dialogs are unchanged.
- A new `GuardrailsDialog` in `RoomDialogs.tsx` edits either a room’s or a bot’s guardrails.
- `ArtifactDialog` gets `paused` (Tab, Esc and an outside press belong to the modal above) and `wide`.
- `FolderPickerModal` gets `aboveDialog`, so it stacks above a stacked dialog.
