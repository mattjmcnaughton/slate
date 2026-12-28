"""Just enough iCalendar (RFC 5545) for calendar sync: read VEVENTs, write Slate's own.

Reading unfolds lines, reads each VEVENT's UID, SUMMARY, DTSTART, DTEND or
DURATION, RRULE, EXDATE, RECURRENCE-ID, and LAST-MODIFIED (else DTSTAMP), and
expands repeats into the asked range with dateutil. Times with a TZID are read in
that zone; floating times are read in the caller's zone. Writing a whole event is
only for Slate's own events; changing someone else's event edits its lines in place
(``edit_event``), so the properties Slate does not know about, such as attendees
and alarms, survive.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from dateutil.rrule import rrulestr


@dataclass(frozen=True)
class Occurrence:
    """One run of an event. ``start`` and ``end`` are aware datetimes, or dates for
    all-day events (``end`` exclusive)."""

    uid: str
    summary: str
    start: datetime | date
    end: datetime | date
    all_day: bool
    repeating: bool
    modified: datetime | None = None  # LAST-MODIFIED, else DTSTAMP
    location: str = ""
    description: str = ""


def unfold(text: str) -> list[str]:
    out: list[str] = []
    for line in re.split(r"\r?\n", text):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        elif line:
            out.append(line)
    return out


def _split(line: str) -> tuple[str, dict[str, str], str]:
    """``NAME;P=V:value`` -> (NAME, {P: V}, value). Quoted parameter values may hold ':'."""
    head, value, quoted = "", "", False
    for i, ch in enumerate(line):
        if ch == '"':
            quoted = not quoted
        elif ch == ":" and not quoted:
            head, value = line[:i], line[i + 1 :]
            break
    else:
        head = line
    name, *params = head.split(";")
    return (
        name.upper(),
        {k.upper(): v.strip('"') for k, _, v in (p.partition("=") for p in params)},
        value,
    )


def unescape(v: str) -> str:
    return re.sub(r"\\([\\;,nN])", lambda m: "\n" if m.group(1) in "nN" else m.group(1), v)


def escape(v: str) -> str:
    return v.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,").replace("\n", "\\n")


def _zone(params: dict[str, str], default: ZoneInfo) -> ZoneInfo:
    tzid = params.get("TZID")
    if not tzid:
        return default
    try:
        return ZoneInfo(tzid)
    except (ZoneInfoNotFoundError, ValueError):
        return default


def parse_value(value: str, params: dict[str, str], tz: ZoneInfo) -> datetime | date:
    value = value.strip()
    if params.get("VALUE") == "DATE" or len(value) == 8:
        return date(int(value[:4]), int(value[4:6]), int(value[6:8]))
    if value.endswith("Z"):
        return datetime.strptime(value, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
    return datetime.strptime(value, "%Y%m%dT%H%M%S").replace(tzinfo=_zone(params, tz))


_DURATION = re.compile(r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?")


def parse_duration(value: str) -> timedelta:
    m = _DURATION.fullmatch(value.strip())
    if not m:
        return timedelta(0)
    sign, w, d, h, mi, s = m.groups()
    delta = timedelta(
        weeks=int(w or 0), days=int(d or 0), hours=int(h or 0), minutes=int(mi or 0)
    ) + timedelta(seconds=int(s or 0))
    return -delta if sign == "-" else delta


def _vevents(lines: list[str]) -> list[list[str]]:
    out: list[list[str]] = []
    cur: list[str] | None = None
    depth = 0
    for line in lines:
        upper = line.upper()
        if upper == "BEGIN:VEVENT":
            cur, depth = [], 0
        elif upper == "END:VEVENT" and cur is not None:
            out.append(cur)
            cur = None
        elif cur is not None:
            # Skip nested components such as VALARM.
            if upper.startswith("BEGIN:"):
                depth += 1
            elif upper.startswith("END:"):
                depth -= 1
            elif depth == 0:
                cur.append(line)
    return out


def _as_dt(v: datetime | date, tz: ZoneInfo) -> datetime:
    return v if isinstance(v, datetime) else datetime(v.year, v.month, v.day, tzinfo=tz)


def occurrences(text: str, start: datetime, end: datetime, tz: ZoneInfo) -> list[Occurrence]:
    """Every run of every VEVENT in ``text`` that overlaps [start, end)."""
    masters: dict[str, dict] = {}
    overrides: list[dict] = []
    for props in _vevents(unfold(text)):
        ev: dict = {"exdates": []}
        for line in props:
            name, params, value = _split(line)
            if name == "UID":
                ev["uid"] = value
            elif name in ("SUMMARY", "LOCATION", "DESCRIPTION"):
                ev[name.lower()] = unescape(value)
            elif name in ("DTSTART", "DTEND", "RECURRENCE-ID"):
                ev[name] = parse_value(value, params, tz)
            elif name in ("LAST-MODIFIED", "DTSTAMP"):
                stamp = parse_value(value, params, ZoneInfo("UTC"))
                if isinstance(stamp, datetime):
                    ev[name] = stamp
            elif name == "DURATION":
                ev["DURATION"] = parse_duration(value)
            elif name == "RRULE":
                ev["RRULE"] = value
            elif name == "EXDATE":
                ev["exdates"] += [parse_value(v, params, tz) for v in value.split(",")]
        if "DTSTART" not in ev:
            continue
        if "RECURRENCE-ID" in ev:
            overrides.append(ev)  # one run of a repeat, moved or renamed
        else:
            masters[ev.get("uid", "")] = ev

    def length(ev: dict) -> timedelta:
        if "DTEND" in ev:
            return _as_dt(ev["DTEND"], tz) - _as_dt(ev["DTSTART"], tz)
        if "DURATION" in ev:
            return ev["DURATION"]
        return timedelta(days=1) if not isinstance(ev["DTSTART"], datetime) else timedelta(0)

    out: list[Occurrence] = []

    def add(ev: dict, at: datetime | date, repeating: bool) -> None:
        all_day = not isinstance(at, datetime)
        span = length(ev)
        finish: datetime | date = at + span if not all_day else at + timedelta(days=span.days or 1)
        if _as_dt(finish, tz) <= start and not (span == timedelta(0) and _as_dt(at, tz) >= start):
            return
        if _as_dt(at, tz) >= end:
            return
        out.append(
            Occurrence(
                uid=ev.get("uid", ""),
                summary=ev.get("summary", ""),
                start=at,
                end=finish,
                all_day=all_day,
                repeating=repeating,
                modified=ev.get("LAST-MODIFIED") or ev.get("DTSTAMP"),
                location=ev.get("location", ""),
                description=ev.get("description", ""),
            )
        )

    moved = {(o.get("uid"), _as_dt(o["RECURRENCE-ID"], tz)) for o in overrides}
    for uid, ev in masters.items():
        first = ev["DTSTART"]
        if "RRULE" not in ev:
            add(ev, first, False)
            continue
        all_day = not isinstance(first, datetime)
        anchor = _as_dt(first, tz)
        rule = rrulestr(ev["RRULE"], dtstart=anchor.replace(tzinfo=None) if all_day else anchor)
        skip = {_as_dt(x, tz) for x in ev["exdates"]}
        lo = (start - length(ev) - timedelta(days=1)).astimezone(anchor.tzinfo)
        hi = end.astimezone(anchor.tzinfo)
        if all_day:
            lo, hi = lo.replace(tzinfo=None), hi.replace(tzinfo=None)
        for run in rule.between(lo, hi, inc=True):
            aware = run.replace(tzinfo=tz) if all_day else run
            if aware in skip or (uid, aware) in moved:
                continue
            add(ev, run.date() if all_day else run, True)
    for ov in overrides:
        add(ov, ov["DTSTART"], True)
    return sorted(out, key=lambda o: (_as_dt(o.start, tz), o.uid))


def is_repeating(text: str) -> bool:
    return any(_split(line)[0] == "RRULE" for line in unfold(text))


def _stamp(v: datetime | date) -> str:
    if isinstance(v, datetime):
        return v.astimezone(UTC).strftime("%Y%m%dT%H%M%SZ")
    return v.strftime("%Y%m%d")


def _prop(name: str, v: datetime | date) -> str:
    return f"{name}:{_stamp(v)}" if isinstance(v, datetime) else f"{name};VALUE=DATE:{_stamp(v)}"


def fold(line: str) -> str:
    """Lines longer than 75 octets continue on the next line after a space."""
    raw = line.encode()
    if len(raw) <= 75:
        return line
    parts, cur = [], b""
    for ch in line:
        b = ch.encode()
        if len(cur) + len(b) > (75 if not parts else 74):
            parts.append(cur.decode())
            cur = b""
        cur += b
    parts.append(cur.decode())
    return "\r\n ".join(parts)


def new_event(
    uid: str,
    summary: str,
    start: datetime | date,
    end: datetime | date,
    now: datetime,
    description: str = "",
    location: str = "",
) -> str:
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Slate//Calendar//EN",
        "BEGIN:VEVENT",
        f"UID:{uid}",
        f"DTSTAMP:{_stamp(now)}",
        f"LAST-MODIFIED:{_stamp(now)}",
        _prop("DTSTART", start),
        _prop("DTEND", end),
        f"SUMMARY:{escape(summary)}",
    ]
    if description:
        lines.append(f"DESCRIPTION:{escape(description)}")
    if location:
        lines.append(f"LOCATION:{escape(location)}")
    lines += ["END:VEVENT", "END:VCALENDAR"]
    return "\r\n".join(fold(line) for line in lines) + "\r\n"


def edit_event(
    text: str,
    summary: str,
    start: datetime | date,
    end: datetime | date,
    now: datetime,
    location: str | None = None,
    description: str | None = None,
) -> str:
    """``text`` with its one VEVENT's summary and times replaced; everything else kept.
    ``location`` and ``description`` replace those too when given ("" removes them)."""
    replaced = {"DTSTART", "DTEND", "DURATION", "SUMMARY", "DTSTAMP", "LAST-MODIFIED"}
    extra: list[str] = []
    for name, value in (("LOCATION", location), ("DESCRIPTION", description)):
        if value is not None:
            replaced.add(name)
            if value:
                extra.append(f"{name}:{escape(value)}")
    out: list[str] = []
    depth = 0
    inside = False
    for line in unfold(text):
        upper = line.upper()
        if upper == "BEGIN:VEVENT":
            inside, depth = True, 0
            out.append(line)
            continue
        if inside and upper == "END:VEVENT":
            out += [
                _prop("DTSTART", start),
                _prop("DTEND", end),
                f"SUMMARY:{escape(summary)}",
                f"DTSTAMP:{_stamp(now)}",
                f"LAST-MODIFIED:{_stamp(now)}",
                *extra,
            ]
            inside = False
            out.append(line)
            continue
        if inside:
            if upper.startswith("BEGIN:"):
                depth += 1
            elif upper.startswith("END:"):
                depth -= 1
            elif depth == 0 and _split(line)[0] in replaced:
                continue
        out.append(line)
    return "\r\n".join(fold(line) for line in out) + "\r\n"
