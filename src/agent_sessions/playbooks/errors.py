"""The one error a playbook bundle raises."""

from __future__ import annotations

from ..error_text import said_with
from ..plugins.manifest import ManifestError


class PlaybookFormatError(ManifestError):
    """A bundle that does not validate. `field` names where (a file, then a dotted path into it).

    A `ManifestError` subclass because the strict table reader is the plugin manifest's
    (`manifest._Reader`); its errors are re-raised as this type with the file prefixed, so a
    caller only ever catches one class.

    Its text is exactly the manifest's ``"<field>: <reason>"``; when the reason is one of our
    sentences (`error_text.said`), the error carries it as a message (#2614 L2 F), so a route
    that answers ``error_text.of(e)`` writes it in the reader's language. The field stays the
    bundle's own path, a plain value.
    """

    def __init__(self, field: str, reason: str):
        super().__init__(field, reason)
        if field:
            self.args = (shown(field, reason),)


def shown(field: str, reason: str) -> str:
    """``"<field>: <reason>"``, a message when ``reason`` is one of ours, else that text."""
    return said_with(
        f"{field}: {reason}", "errorsPlaybookFormat.field.at", "reason", reason, field=field
    )


def of(e: ManifestError) -> str:
    """What ``e`` says, as :func:`shown` for a plain `ManifestError` with a field (a direct step
    prompt's reader raises those), else `error_text.of`."""
    from .. import error_text

    if e.field and not isinstance(e, PlaybookFormatError):
        return shown(e.field, e.reason)
    return error_text.of(e)
