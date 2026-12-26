"""#2634 W3 — the SPA's stock HQ roster fixture is what the server serves, never a hand-kept list.

`web/src/test/hqRoster.fixture.json` is the roster every Vitest renders HQ with and the one the
e2e suite's returning browser holds (`web/e2e/hqRoster.ts`). The client keeps no list of contacts
(`GET /api/hq/contacts` is the one roster), so this fixture is generated from the server and this
test fails when it drifts — regenerate it from ``routes.hq_contacts.roster_view()``.
"""

from __future__ import annotations

import json
from pathlib import Path

from agent_sessions import brand
from agent_sessions.routes import hq_contacts as routes

FIXTURE = Path(__file__).resolve().parents[1] / "web" / "src" / "test" / "hqRoster.fixture.json"


def test_the_web_hq_roster_fixture_is_the_stock_roster(monkeypatch):
    monkeypatch.delenv(brand.EDITION_ENV, raising=False)
    monkeypatch.delenv(brand.BRAND_DIR_ENV, raising=False)
    brand.reset()
    try:
        served = routes.roster_view(brand.init({}))
    finally:
        brand.reset()
    assert json.loads(FIXTURE.read_text()) == {
        **served,
        "chosen_removed": False,
    }, "web/src/test/hqRoster.fixture.json drifted from the stock roster — regenerate it"
