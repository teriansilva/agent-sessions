"""The bounded front matter reader (#2849) reads what skills write, and never raises."""

from __future__ import annotations

import pytest
import yaml

from agent_sessions import front_matter

CASES = [
    "name: x\ndescription: Plain words here.",
    "name: \"a: b\"\ndescription: 'it''s fine'",
    "description: >-\n  Folded\n  text.\nname: y",
    "description: |\n  Line one\n  line two\nname: y",
    "platforms: [linux, macos]\ntags: []",
    "platforms:\n  - linux\n  - macos",
    "platforms:\n- linux\n- macos",
    "metadata:\n  hermes:\n    tags: [A, B]\n    requires_toolsets: [terminal]\n  other: x",
    "prerequisites:\n  commands: [git]\n  env_vars:\n    - A_KEY\n    - B_KEY",
    "required_environment_variables:\n  - name: A_KEY\n    prompt: Your key\n  - name: B_KEY",
    "name: x # a comment\n# another\nlicense: MIT",
]


@pytest.mark.parametrize("text", CASES)
def test_it_reads_a_skills_front_matter_as_yaml_does(text):
    def strings(v):  # a block is read as one line: every use shows it on one
        if isinstance(v, dict):
            return {k: strings(x) for k, x in v.items()}
        if isinstance(v, list):
            return [strings(x) for x in v]
        return " ".join(v.split()) if isinstance(v, str) else v

    got = front_matter.parse(f"---\n{text}\n---\nbody\n")
    assert strings(got) == strings(yaml.safe_load(text))


@pytest.mark.parametrize(
    "text",
    [
        "",
        "no front matter",
        "---\nnever closed",
        "---\n: : :\n\t- x\n---\n",
        "---\n" + "a:\n " * 500 + "\n---\n",
        "---\n" + "".join(f"{' ' * i}k{i}:\n" for i in range(300)) + "---\n",
        "---\nx: &a [*a, *a]\ny: !!python/object:os.system [id]\n---\n",
        "---\nx: [" + "[" * 5000 + "\n---\n",
        "---\nx: \x00\u2028\n---\n",
    ],
)
def test_anything_else_is_a_dict_and_never_an_error(text):
    assert isinstance(front_matter.parse(text), dict)
