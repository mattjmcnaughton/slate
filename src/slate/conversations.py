"""Assistant conversations: which one a send continues, and what a new one is called.

Pure rules, no I/O; the caller passes ``now``. A conversation is created by its
first message, so it is never empty, and is kept until archived.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Protocol

RESUME_WINDOW = timedelta(hours=2)
TITLE_MAX = 60


class _Resumable(Protocol):
    @property
    def last_message_at(self) -> datetime | None: ...
    @property
    def archived_at(self) -> datetime | None: ...


def resume_target[C: _Resumable](conversations: Iterable[C], now: datetime) -> C | None:
    """The newest unarchived conversation if its last message is under 2 hours old."""
    live = [c for c in conversations if c.archived_at is None and c.last_message_at is not None]
    if not live:
        return None
    newest = max(live, key=lambda c: c.last_message_at or now)
    last = newest.last_message_at
    return newest if last is not None and now - last < RESUME_WINDOW else None


def title_for(content: str, image_count: int = 0) -> str:
    """The first message's opening words on one line, at most 60 characters."""
    text = " ".join(content.split())
    if not text:
        if image_count == 1:
            return "An image"
        return f"{image_count} images" if image_count else "New conversation"
    if len(text) <= TITLE_MAX:
        return text
    room = TITLE_MAX - 1  # the ellipsis takes one
    head = text[: room + 1]
    cut = head.rfind(" ")
    head = head[:cut] if cut > 0 else text[:room]
    return head.rstrip() + "…"
