"""One-hop physical-key resolution on plain maps and request-local snapshots (#2747)."""

import pytest

from agent_sessions import engines


def test_snapshot_is_ordered_read_only_and_detached():
    source = {"zeta": "t", "mid": "m", "alpha": "t"}
    snap = engines.alias_snapshot(source)
    assert list(snap.items()) == list(source.items())
    assert engines.logical_key("zeta", snap) == "t"
    with pytest.raises(TypeError):
        snap["zeta"] = "other"

    source["zeta"] = "new"
    assert snap["zeta"] == "t"
    assert engines.physical_key("t", snap) == "zeta"
    assert engines.physical_key("t", engines.alias_snapshot(source)) == "alpha"


def test_first_placeholder_wins_even_in_a_chain():
    # zeta comes first even though alpha sorts earlier. A key that's also a
    # placeholder must still resolve back to its own predecessor, just once.
    aliases = {"zeta": "t", "alpha": "t", "t": "u", "u": "v"}
    for view in (aliases, engines.alias_snapshot(aliases)):
        assert engines.physical_key("t", view) == "zeta"
        assert engines.physical_key("u", view) == "t"
        assert engines.physical_key("v", view) == "u"
        assert engines.physical_key("zeta", view) == "zeta"
        assert engines.physical_key("unknown", view) == "unknown"
    assert engines.physical_key("unknown", engines.alias_snapshot({})) == "unknown"
