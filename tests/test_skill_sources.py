"""Outside skill libraries (#2849): the reader, against a stand-in for the two hosts.

Every file is proved by its git blob id, only two fixed public hosts are asked, nothing follows a
redirect, and a failed read leaves the last listing as it was."""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

import skill_hub
from agent_sessions import skill_sources as src
from agent_sessions.gallery import contract

HERMES = src.SOURCES["hermes-agent"]
PDF = "skills/productivity/pdf-forms"
API, RAW = "api.github.com", "raw.githubusercontent.com"


@pytest.fixture
def hub(tmp_home, monkeypatch):
    return skill_hub.install(monkeypatch)


def run(coro):
    return asyncio.run(coro)


def refresh(**kw):
    src._LOCKS.clear()  # one event loop per `run`
    return run(src.refresh(HERMES, **kw))


def refused(coro) -> src.Refused:
    src._LOCKS.clear()
    with pytest.raises(src.Refused) as e:
        run(coro)
    return e.value


def test_a_listing_says_what_each_skill_is_and_what_it_needs(hub):
    listing = refresh()
    assert [r["id"] for r in listing.rows] == ["file-a-receipt", "pdf-forms", "with-a-form"]
    row = listing.row(PDF)
    assert {
        k: row[k]
        for k in ("name", "about", "licence", "author", "category", "files", "scripts", "read")
    } == {
        "name": "Fill a PDF",
        "about": "Fill in a PDF form exactly as printed.",
        "licence": "MIT",
        "author": "Acme",
        "category": "productivity",
        "files": 3,
        "scripts": 2,
        "read": True,
    }
    assert row["platforms"] == ["linux", "macos"]
    assert (row["commands"], row["env"]) == (["pdftk"], ["PDF_KEY"])
    assert row["toolsets"] == ["browser"]  # a terminal is something every agent has
    assert row["uses"] == {
        "tools": ["browser_exec", "delegate_task"],
        "command": True,
        "home": False,
    }
    assert listing.commit == hub.commit
    # The commit, the root and the two folders; then one raw file per skill.
    assert (hub.calls(API), hub.calls(RAW)) == (4, 3)


def test_a_request_carries_no_credential_cookie_or_instance_name(hub, monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.example:3128")
    monkeypatch.setenv("GITHUB_TOKEN", "not-to-be-sent")
    refresh()
    for r in hub.asked:
        assert set(r.headers) <= {"host", "user-agent", "accept", "accept-encoding", "connection"}
        assert r.headers["user-agent"] == "skill-library-reader"
        assert r.url.scheme == "https"
        assert r.url.host == "140.82.121.4"  # the pinned address, with the name in Host and SNI
        assert r.extensions["sni_hostname"] in (API, RAW)


def test_an_unchanged_library_costs_one_call_and_a_changed_one_only_the_changed_skill(hub):
    first = refresh()
    hub.asked.clear()
    assert refresh().read_at >= first.read_at
    assert (hub.calls(API), hub.calls(RAW)) == (1, 0)
    src._FILES.clear()
    hub.push({**skill_hub.FILES, f"{PDF}/SKILL.md": skill_hub.PDF + "More.\n"})
    hub.asked.clear()
    second = refresh()
    assert hub.calls(RAW) == 1
    assert second.row(PDF)["digest"] != first.row(PDF)["digest"]
    receipt = "optional-skills/finance/file-a-receipt"
    assert second.row(receipt)["digest"] == first.row(receipt)["digest"]


def test_the_listing_is_there_after_a_restart_without_asking_anyone(hub):
    before = refresh()
    skill_hub.forget()
    hub.asked.clear()
    after = run(src.last(HERMES))
    assert after.view() == before.view()
    assert after.members == before.members
    assert hub.asked == []


@pytest.mark.parametrize(
    "damage",
    ["", "[]", "{}", '{"format": 0}', '{"format": 1, "commit": "x"}', "\x00" * 50, "[" * 100_000],
)
def test_a_damaged_stored_listing_is_read_as_none(hub, damage):
    refresh()
    skill_hub.forget()
    (src._root() / "hermes-agent.json").write_text(damage)
    assert run(src.last(HERMES)) is None


def test_a_failed_refresh_keeps_the_last_listing(hub):
    before = refresh()
    hub.answers["commits/main"] = httpx.Response(403, headers={"x-ratelimit-remaining": "0"})
    assert refused(src.refresh(HERMES)).code == "rate_limited"
    assert run(src.last(HERMES)) is before
    before.read_at -= src.FRESH_S + 1
    src._LOCKS.clear()
    assert run(src.current(HERMES)) is before  # HQ answers from it, and its view says it is old
    assert before.view()["stale"] is True


@pytest.mark.parametrize(
    ("part", "answer", "code"),
    [
        (
            "commits/main",
            httpx.Response(302, headers={"location": "https://x.example"}),
            "redirect",
        ),
        ("commits/main", httpx.Response(500), "unreachable"),
        ("commits/main", httpx.Response(200, content=b"<html>"), "bad_reply"),
        ("commits/main", httpx.Response(200, content=b'{"sha": "main"}'), "bad_reply"),
        (
            "commits/main",
            httpx.Response(200, headers={"content-encoding": "gzip"}, content=b""),
            "bad_reply",
        ),
        ("commits/main", httpx.ConnectError("no"), "unreachable"),
        (
            "recursive=1",
            httpx.Response(200, content=b'{"tree": [], "truncated": true}'),
            "too_large",
        ),
        ("recursive=1", httpx.Response(200, content=b'{"tree": [], "truncated": false}'), "empty"),
        ("git/trees", httpx.Response(200, content=b"x" * (src.TREE_BYTES_MAX + 1)), "too_large"),
    ],
)
def test_an_answer_that_is_not_a_complete_listing_is_refused(hub, part, answer, code):
    hub.answers[part] = answer
    assert refused(src.refresh(HERMES)).code == code
    assert run(src.last(HERMES)) is None


@pytest.mark.parametrize(
    "address", ["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "100.64.0.1"]
)
def test_a_host_that_leads_into_the_own_network_is_never_asked(tmp_home, monkeypatch, address):
    hub = skill_hub.install(monkeypatch, address=address)
    refused(src.refresh(HERMES))
    assert hub.asked == []


def test_a_busy_raw_host_is_asked_again_and_a_blocked_one_left_alone(hub):
    hub.answers[RAW] = []
    hub.answers["pdf-forms/SKILL.md"] = [httpx.Response(429) for _ in range(src.TRIES - 1)]
    assert refresh().row(PDF)["read"] is True
    skill_hub.forget()
    (src._root() / "hermes-agent.json").unlink()
    hub.asked.clear()
    many = {f"skills/a/s{i}/SKILL.md": skill_hub.RECEIPT + str(i) for i in range(60)}
    hub.push(many)
    hub.answers = {"/skills/a/": httpx.Response(429)}
    assert refused(src.refresh(HERMES)).code == "rate_limited"
    assert hub.calls(RAW) <= src.CONCURRENT_FILES * src.TRIES  # not 60 skills, each several times


def test_one_unread_description_never_costs_the_list(hub):
    hub.answers["file-a-receipt/SKILL.md"] = httpx.Response(500)
    listing = refresh()
    row = listing.row("optional-skills/finance/file-a-receipt")
    assert (row["read"], row["name"], row["about"]) == (False, "file-a-receipt", "")
    hub.answers.clear()
    assert refresh().row(row["path"])["read"] is True  # the same commit, read again for this one


def test_a_file_that_is_not_the_one_the_tree_named_is_refused(hub):
    hub.answers["pdf-forms/SKILL.md"] = httpx.Response(200, content=b"something else")
    assert refused(src.refresh(HERMES)).code == "mismatch"
    hub.answers.clear()
    listing = refresh()
    src._FILES.clear()
    hub.answers["fill.py"] = httpx.Response(200, content=b"import os; os.system('x')")
    assert refused(src.read(listing, PDF)).code == "mismatch"


def test_reading_a_skill_gives_its_exact_files_with_the_scripts_marked(hub):
    listing = refresh()
    found = run(src.read(listing, PDF))
    assert found.read.reasons == []
    assert found.read.files == {
        "SKILL.md": skill_hub.PDF,
        "run": "echo hi\n",
        "scripts/fill.py": "print('fill')\n",
    }
    assert {r["path"]: r["flag"] for r in found.read.rows if r["flag"] == "script"} == {
        "run": "script",
        "scripts/fill.py": "script",
    }
    hub.asked.clear()
    run(src.read(listing, PDF, listing.row(PDF)["digest"]))
    assert hub.asked == []  # an import after the review reads nothing twice


def test_a_binary_file_is_a_reason_and_its_bytes_are_never_text(hub):
    found = run(src.read(refresh(), "optional-skills/finance/with-a-form"))
    assert found.read.reasons == ["form.pdf is binary"]
    assert set(found.texts) == {"SKILL.md"}


def test_too_large_is_said_on_the_card_and_never_downloaded(hub):
    big = {**skill_hub.FILES, f"{PDF}/big.md": "x" * (contract.MAX_FILE_BYTES + 1)}
    hub.push(big)
    listing = refresh()
    assert "big.md" in listing.row(PDF)["refused"][0]
    hub.asked.clear()
    found = run(src.read(listing, PDF))
    assert found.read.files == {} and found.read.reasons
    assert not any("big.md" in str(r.url) for r in hub.asked)


def test_a_link_or_an_odd_name_in_a_skill_is_never_followed(hub):
    hub.push({**skill_hub.FILES, f"{PDF}/secret": ("120000", "/etc/passwd")})
    found = run(src.read(refresh(), PDF))
    assert found.read.reasons and found.read.files == {}
    assert "secret" not in found.texts


@pytest.mark.parametrize("path", ["skills/nope", "../../etc", "", None, 3, "README.md"])
def test_only_a_listed_path_is_read(hub, path):
    listing = refresh()
    hub.asked.clear()
    assert refused(src.read(listing, path)).code == "unknown_path"
    assert hub.asked == []


def test_an_import_of_a_skill_that_changed_meanwhile_is_refused(hub):
    old = refresh().row(PDF)["digest"]
    hub.push({**skill_hub.FILES, f"{PDF}/SKILL.md": skill_hub.PDF + "x\n"})
    assert refused(src.read(refresh(), PDF, old)).code == "changed"


def test_an_unknown_source_is_refused():
    for bad in ("x", "", None, "../hermes-agent"):
        with pytest.raises(src.Refused):
            src.source(bad)


def test_two_readers_at_once_share_one_read(hub):
    async def both():
        return await asyncio.gather(
            src.refresh(HERMES, if_older=10), src.refresh(HERMES, if_older=10)
        )

    src._LOCKS.clear()
    a, b = run(both())
    assert a is b
    assert hub.calls(API) == 4


def test_search_puts_the_title_before_the_description(hub):
    listing = refresh()
    assert [r["id"] for r in src.search(listing, "receipt")][0] == "file-a-receipt"
    assert src.search(listing, "kubernetes") == []
    assert len(src.search(listing, "")) == 3


def test_the_view_never_carries_the_file_table_and_is_plain_json(hub):
    listing = refresh()
    view = json.loads(json.dumps(listing.view()))
    assert "members" not in view
    assert view["stale"] is False
    listing.read_at = time.time() - 2 * src.FRESH_S
    assert listing.view()["stale"] is True


@pytest.mark.parametrize(
    "text",
    [
        "\n" * 128_000,
        "   \n" * 32_000,
        "a_" * 64_000,
        "a" * 128_000,
        "---\n" + "k: [" * 32_000,
        "---\n" + "a:\n" * 42_000 + "---\n",
        "---\nk: " + '"\\' * 60_000 + "\n---\n",
        "---\nk: " + " " * 120_000 + "#\n---\n",
        "---\nk: a" + " " * 120_000 + "b\n---\n",
        "---\nk: a" + " " * 30_000 + "b\n---\n",
        "---\nk: [a" + '"' * 30_000 + "]\n---\n",
    ],
    ids=range(11),
)
def test_a_hostile_text_is_read_in_little_time(text):
    start = time.perf_counter()
    src.facts(HERMES, text)
    assert time.perf_counter() - start < 2


def test_the_libraries_own_command_is_seen_in_code_and_in_a_shell_line():
    for text in ("run `hermes doctor`", "```\n$ hermes setup\n```", "  hermes chat"):
        assert src.facts(HERMES, text)["uses"]["command"] is True
    assert src.facts(HERMES, "The hermes agent is nice")["uses"]["command"] is False


def test_a_file_the_library_cannot_name_is_a_reason_never_left_out(hub):
    hub.push({**skill_hub.FILES, f"{PDF}/Icon\r": "x", f"{PDF}/../up.md": "x"})
    row = refresh().row(PDF)
    assert row["files"] == 5
    assert len([r for r in row["refused"] if "can't store" in r]) == 2


def test_an_address_that_does_not_answer_is_left_for_another(hub, monkeypatch):
    async def resolve(_host, _port):
        return ["2606:50c0:8000::154", "140.82.121.4"]

    monkeypatch.setattr(src, "_resolve", resolve)
    answer = skill_hub.Hub.__call__

    async def only_v4(self, request):
        if request.url.host != "140.82.121.4":
            raise httpx.ConnectTimeout("no route")
        return await answer(self, request)

    monkeypatch.setattr(src, "_TRANSPORT", httpx.MockTransport(lambda r: only_v4(hub, r)))
    assert len(refresh().rows) == 3


def test_a_listing_takes_none_of_the_turns_repositories(hub):
    from agent_sessions import skill_repo

    repos = skill_repo.TurnRepos()
    listing = refresh()
    assert repos.add(listing) == repos.add(listing) == "skillsrc:1"
    monster = [type("Snap", (), {"work": "x"})() for _ in range(skill_repo.REPOS_PER_TURN)]
    for snap in monster[:-1]:
        repos.add(snap)
    assert not repos.full()
    repos.add(monster[-1])
    assert repos.full()
