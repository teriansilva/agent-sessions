"""Words the server sends as data, in the SPA's catalog (#2614 L2).

The server sends an HQ operation card's ``label`` and ``verb`` as English beside its ``op``, and a
bell row's source word beside its ``kind``. The SPA shows the catalog's message for that id instead
(``web/src/components/ask/opWords.ts``, ``NotificationRow.tsx``), so the words follow the UI
language. The catalog's English must therefore be the server's words exactly, or an English UI
would show something the server never said. A verb the server computes (``verb_of``) has no
message, and the card shows it as sent.
"""

import json
from pathlib import Path

from agent_sessions import ask_messages, ask_operations, ask_proposals, hq_shell, notify_source

LOCALES = Path(__file__).resolve().parents[1] / "web" / "src" / "locales" / "en"
CATALOG = LOCALES / "hqOps.json"


def _english() -> dict[str, str]:
    return json.loads(CATALOG.read_text(encoding="utf-8"))


def test_every_operation_word_is_the_catalogs_english():
    english = _english()
    for op in ask_operations.CATALOG.values():
        assert english.get(f"{op.id}.label") == op.label, op.id
        if op.verb_of is None:
            assert english.get(f"{op.id}.verb") == op.verb, op.id
        else:
            # A computed verb ("Save as version 3") is shown as the server sent it.
            assert f"{op.id}.verb" not in english, op.id


def test_the_acts_without_an_operation_have_their_label():
    english = _english()
    for op, label in (
        (ask_proposals.ACT_OP, ask_proposals.ACT_LABEL),
        (ask_messages.ACT_OP, ask_messages.ACT_LABEL),
        (hq_shell.ACT_OP_RUN, hq_shell.ACT_LABEL_RUN),
        (hq_shell.ACT_OP_WRITE, hq_shell.ACT_LABEL_WRITE),
    ):
        assert english.get(f"{op}.label") == label, op


def test_the_catalog_names_no_operation_the_server_lacks():
    known = set(ask_operations.CATALOG) | {
        ask_proposals.ACT_OP,
        ask_messages.ACT_OP,
        hq_shell.ACT_OP_RUN,
        hq_shell.ACT_OP_WRITE,
    }
    ops = {key.rsplit(".", 1)[0] for key in _english()}
    assert ops - known == set()


def test_a_notification_sources_kind_word_is_the_catalogs_english():
    # The bell's source chip shows ``shell.bell.source.<kind>`` by the kind the row carries
    # (``NotificationRow.tsx``); the product's own kind keeps the server's word, its name.
    shell = json.loads((LOCALES / "shell.json").read_text(encoding="utf-8"))
    for kind in notify_source.KINDS:
        if kind == "battlelab":
            assert f"bell.source.{kind}" not in shell
            continue
        assert shell.get(f"bell.source.{kind}") == notify_source.LABEL[kind], kind
