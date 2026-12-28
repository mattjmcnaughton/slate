"""Planning hours: when the owner's day runs, and the weekly times that are taken.

Plan in the calendar, the morning plan, and ``get_free_busy`` look for free time
between ``day_start`` and ``day_end``, and leave alone the times the owner marked
unavailable, such as work on weekdays from 9 to 6. An unavailable time can be skipped
on dates (a day off, a week away) without changing its weekly rule: it is free on those
dates and back afterwards. Stored on the workspace as JSON (``Settings.planning``);
nothing stored means 9 to 6 with no unavailable times.
"""

from __future__ import annotations

from datetime import date, time, timedelta
from typing import Any, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

# A skip that ended longer ago than this is dropped the next time planning is saved.
SKIP_KEEP_DAYS = 30


class Skip(BaseModel):
    """Dates an unavailable time does not apply on, first and last day included."""

    model_config = ConfigDict(extra="forbid")

    start: date
    end: date

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.end < self.start:
            raise ValueError("Skipped dates end on or after the day they start")
        return self


class Unavailable(BaseModel):
    """A time of the week when nothing should be planned."""

    model_config = ConfigDict(extra="forbid")

    label: str = Field(default="", max_length=60, description="What it is, such as Work.")
    days: list[int] = Field(
        min_length=1, max_length=7, description="Weekdays it covers: 0 is Monday, 6 is Sunday."
    )
    start: time
    end: time
    skip: list[Skip] = Field(
        default=[],
        max_length=20,
        description="Dates it is skipped on: free then, and back afterwards.",
    )

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.end <= self.start:
            raise ValueError("An unavailable time ends after it starts")
        self.skip = sorted(self.skip, key=lambda s: (s.start, s.end))
        if any(not 0 <= d <= 6 for d in self.days):
            raise ValueError("Days are 0 (Monday) to 6 (Sunday)")
        self.days = sorted(set(self.days))
        self.start = self.start.replace(second=0, microsecond=0)
        self.end = self.end.replace(second=0, microsecond=0)
        return self


class Planning(BaseModel):
    model_config = ConfigDict(extra="forbid")

    day_start: time = Field(default=time(9), description="Free time is looked for from here.")
    day_end: time = Field(default=time(18), description="And up to here.")
    unavailable: list[Unavailable] = Field(default=[], max_length=20)

    @model_validator(mode="after")
    def _check(self) -> Self:
        if self.day_end <= self.day_start:
            raise ValueError("The day ends after it starts")
        self.day_start = self.day_start.replace(second=0, microsecond=0)
        self.day_end = self.day_end.replace(second=0, microsecond=0)
        return self


def read(settings: Any) -> Planning:
    """The workspace's planning hours, or the defaults when what is stored cannot be read."""
    try:
        return Planning.model_validate(settings.planning or {})
    except ValueError:
        return Planning()


def stored(planning: Planning, today: date) -> dict[str, Any]:
    """What to keep: everything but the skips that ended long ago."""
    oldest = today - timedelta(days=SKIP_KEEP_DAYS)
    for u in planning.unavailable:
        u.skip = [s for s in u.skip if s.end >= oldest]
    return planning.model_dump(mode="json")


def unavailable_on(planning: Planning, day: date) -> list[Unavailable]:
    """The unavailable times that fall on ``day`` and are not skipped then, earliest first."""
    return sorted(
        (
            u
            for u in planning.unavailable
            if day.weekday() in u.days and not any(s.start <= day <= s.end for s in u.skip)
        ),
        key=lambda u: u.start,
    )
