/** A suggestion's note read off the list is put into words where it is shown (#2614 L1, Hermes
 *  10578 on #2893): seen waiting, then expired or withdrawn, and the language switched while the
 *  note is up, it reads in the new language. A decision's outcome keeps its own message. */
import { afterEach, expect, test } from "vitest";
import { activateLanguage, i18n, resetI18nForTests } from "./i18n/runtime";
import { keep, said } from "./i18n/said";
import type { PeerSuggestion } from "./federation";
import { cardNoteMessage, suggestionCardsInit, suggestionCardsReduce, type SuggestionCardsState } from "./federationInput";

afterEach(() => resetI18nForTests());

const t = (id: string, values?: Record<string, unknown>) => i18n._(id, values);
const row = (over: Partial<PeerSuggestion> = {}) =>
  ({
    suggestion_id: "sAbCdEfGhIjKlMnOpQrStU",
    grant_id: "g7Jx9aBcDeFgHiJkLmNoPq",
    session_key: "codex-api:x",
    peer_id: "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl",
    peer_name: "gpu-box",
    actor: "",
    text: "Please keep the old entry point.",
    state: "pending",
    approved_text: null,
    approved_by: null,
    approved_at: null,
    edited: false,
    handoff: null,
    end_reason: null,
    created_at: 100,
    updated_at: 100,
    expires_at: 100 + 86400,
    ...over,
  }) as PeerSuggestion;
const list = (state: SuggestionCardsState, rows: unknown, now = 1000) =>
  suggestionCardsReduce(state, { type: "list", rows, now });

test("pending, then expired, then a language switch: the note reads in the new language", async () => {
  const s = list(list(suggestionCardsInit, [row()]), [row({ state: "expired" })], 2000);
  expect(said(t, cardNoteMessage(s.cards[0]))).toBe("This suggestion expired.");
  await activateLanguage("de");
  expect(said(t, cardNoteMessage(s.cards[0]))).toBe("Dieser Vorschlag ist abgelaufen.");
});

test("pending, then withdrawn by the peer: the peer's name stays as it came", async () => {
  const s = list(list(suggestionCardsInit, [row()]), [row({ state: "withdrawn", end_reason: "peer" })], 2000);
  expect(said(t, cardNoteMessage(s.cards[0]))).toBe("gpu-box withdrew this suggestion.");
  await activateLanguage("de");
  expect(said(t, cardNoteMessage(s.cards[0]))).toBe("gpu-box hat diesen Vorschlag zurückgezogen.");
});

test("a decision's outcome keeps the message it was given", () => {
  const s = suggestionCardsReduce(list(suggestionCardsInit, [row()]), {
    type: "outcome",
    id: row().suggestion_id,
    text: keep("federation.suggestion.expired"),
    word: "expired",
    now: 2000,
  });
  expect(cardNoteMessage(s.cards[0])).toEqual(keep("federation.suggestion.expired"));
});
