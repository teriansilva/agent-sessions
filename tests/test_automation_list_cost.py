"""One template-library read per automation response, including the complete list (#2657)."""

import time
from collections import Counter
from functools import wraps

from agent_sessions import automations_store as store
from agent_sessions import parsed_file, projects, templates
from agent_sessions.routes import automations as routes
from test_automation_blocks import _body, world  # noqa: F401


def test_the_complete_list_validates_each_template_once_within_300_ms(world, monkeypatch):  # noqa: F811
    projects.create("Notes", default_folder=world)
    for i in range(100):
        template = templates.create_template(
            {"name": f"T{i}", "body": "Do {{x}}", "fields": [{"name": "x"}]}
        )
        routes._create(_body(world, {"template_id": template["id"], "values": {"x": "y"}}, f"A{i}"))
    row = store.list_all()[0]
    calls = Counter()

    def count(mp, name):
        original = getattr(templates, name)

        @wraps(original)
        def counted(*args, **kwargs):
            calls[name] += 1
            return original(*args, **kwargs)

        mp.setattr(templates, name, counted)

    with monkeypatch.context() as mp:
        for name in ("_read", "_coerce_record", "uploads_dir"):
            count(mp, name)
        for read in (routes._list, lambda: routes.public(row)):
            # As after a restart, then again with the library unchanged (#3008).
            parsed_file._kept.clear()
            templates._checked.clear()
            for checked in (100, 0):
                calls.clear()
                assert read()
                assert calls["_read"] == 1
                assert calls["_coerce_record"] == checked
                assert calls["uploads_dir"] <= 1

    # Time the synchronous handler on its reading thread, without the instrumentation.
    # This first request warms the caches. The p95 nearest rank of 20 is the 19th.
    assert len(routes._list()["automations"]) == 100
    cpu, wall = [], []
    for _ in range(20):
        w0, c0 = time.perf_counter(), time.thread_time()
        result = routes._list()
        cpu.append((time.thread_time() - c0) * 1000)
        wall.append((time.perf_counter() - w0) * 1000)
        assert len(result["automations"]) == 100
    p95 = sorted(cpu)[18]
    print(f"100 automation list p95 CPU {p95:.1f} ms, wall {sorted(wall)[18]:.1f} ms")
    assert p95 < 300
