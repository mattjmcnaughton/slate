"""Which conversation a send continues, and what a new one is called."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from slate.conversations import RESUME_WINDOW, TITLE_MAX, resume_target, title_for
from slate.domain import AgentConversation, new_id

NOW = datetime(2026, 12, 28, 15, 0, tzinfo=UTC)


def _convo(ago: timedelta, archived: bool = False) -> AgentConversation:
    return AgentConversation(
        user_id=new_id(),
        title="x",
        last_message_at=NOW - ago,
        archived_at=NOW if archived else None,
    )


def test_resumes_the_newest_under_two_hours_old():
    newest = _convo(RESUME_WINDOW - timedelta(seconds=1))
    older = _convo(timedelta(minutes=5) + RESUME_WINDOW)
    assert resume_target([older, newest], NOW) is newest


def test_two_hours_or_more_starts_a_new_one():
    assert resume_target([_convo(RESUME_WINDOW)], NOW) is None
    assert resume_target([_convo(RESUME_WINDOW + timedelta(seconds=1))], NOW) is None
    assert resume_target([], NOW) is None


def test_only_the_newest_counts_and_archived_ones_never_resume():
    fresh_archived = _convo(timedelta(minutes=1), archived=True)
    stale = _convo(timedelta(hours=3))
    assert resume_target([fresh_archived, stale], NOW) is None
    live = _convo(timedelta(minutes=30))
    assert resume_target([fresh_archived, live], NOW) is live


@pytest.mark.parametrize(
    ("content", "images", "title"),
    [
        ("  Plan\n the   kitchen\t", 0, "Plan the kitchen"),
        ("a" * TITLE_MAX, 0, "a" * TITLE_MAX),
        ("", 1, "An image"),
        ("  \n", 3, "3 images"),
        ("", 0, "New conversation"),
        ("Look at this", 2, "Look at this"),
    ],
)
def test_titles(content, images, title):
    assert title_for(content, images) == title


def test_long_titles_are_cut_at_a_word_boundary():
    words = "Plan the kitchen remodel: tiles, cabinets, lighting, and the plumber visit"
    title = title_for(words)
    assert title == "Plan the kitchen remodel: tiles, cabinets, lighting, and…"
    assert len(title) <= TITLE_MAX
    # A word that ends exactly at the limit is kept whole.
    exact = "b" * (TITLE_MAX - 1) + " more"
    assert title_for(exact) == "b" * (TITLE_MAX - 1) + "…"
    # One very long word is cut where it has to be.
    assert title_for("c" * 100) == "c" * (TITLE_MAX - 1) + "…"
    assert title_for("x" * (TITLE_MAX + 1)) == "x" * (TITLE_MAX - 1) + "…"
