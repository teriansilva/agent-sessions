"""The shape of a variable name (#2511): one definition, every validator and token parser derived.

A variable name is a lowercase letter followed by lowercase letters, digits or ``_``, at most
:data:`VARIABLE_NAME_MAX` characters. The same name is a template field, a playbook variable or
credential, an automation's template value key, an MCP server's variable reference, an HQ
secret-capture name and a ``secret_path`` lookup, so each of those reads its limit from here.
Before #2511 each held its own ``{0,31}`` copy and a longer name could be stored yet go unexpanded.

Other identifiers that happen to share the old 32-character shape (step ids, action inputs and
outputs, webhook fields, effort levels) are not variable names and do not use this module.
"""

from __future__ import annotations

import re

#: The longest variable name. Raised from 32 (#2511); every 1–32 character name stays valid.
VARIABLE_NAME_MAX = 64

#: The pattern body, unanchored, for embedding in token patterns.
VARIABLE_NAME_PATTERN = rf"[a-z][a-z0-9_]{{0,{VARIABLE_NAME_MAX - 1}}}"

#: Use with ``fullmatch``.
VARIABLE_NAME_RE = re.compile(VARIABLE_NAME_PATTERN)

#: ``{{name}}`` in a template body; group 1 is the name.
FIELD_TOKEN_RE = re.compile(rf"\{{\{{({VARIABLE_NAME_PATTERN})\}}\}}")

#: ``{{secret_path:name}}`` in a playbook step; group 1 is the name.
SECRET_PATH_TOKEN_RE = re.compile(rf"\{{\{{secret_path:({VARIABLE_NAME_PATTERN})\}}\}}")

#: The rule in words, for error messages.
VARIABLE_NAME_RULE = (
    "a lowercase letter followed by letters, digits or '_' " f"(max {VARIABLE_NAME_MAX} characters)"
)
