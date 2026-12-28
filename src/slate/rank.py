"""Order keys: strings that sort in the owner's order, so a move writes one row.

A key sits between its neighbours (``key_between``), so moving an item never
renumbers the others. Keys compare as plain strings, byte by byte: SQL columns
use the "C" collation, and JavaScript's ``<`` agrees.

This is the fractional indexing scheme of https://observablehq.com/@dgreensp/
implementing-fractional-indexing: an integer part whose first character gives
its length, then a fraction without trailing zeros. Appending keeps keys short
(the integer part counts up), and inserting between two keys only adds a digit
when they are adjacent.
"""

from __future__ import annotations

DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
_ZERO = DIGITS[0]
_SMALLEST_INTEGER = "A" + _ZERO * 26
FIRST = "a" + _ZERO


def _midpoint(a: str, b: str | None) -> str:
    """A fraction strictly between fractions ``a`` and ``b`` (None: no upper bound)."""
    if b is not None:
        n = 0
        while (a[n] if n < len(a) else _ZERO) == b[n]:
            n += 1
        if n > 0:
            return b[:n] + _midpoint(a[n:], b[n:])
    da = DIGITS.index(a[0]) if a else 0
    db = DIGITS.index(b[0]) if b is not None else len(DIGITS)
    if db - da > 1:
        return DIGITS[(da + db + 1) // 2]
    if b is not None and len(b) > 1:
        return b[:1]
    return DIGITS[da] + _midpoint(a[1:], None)


def _integer_length(head: str) -> int:
    if "a" <= head <= "z":
        return ord(head) - ord("a") + 2
    if "A" <= head <= "Z":
        return ord("Z") - ord(head) + 2
    raise ValueError(f"invalid order key head {head!r}")


def _integer_part(key: str) -> str:
    n = _integer_length(key[0])
    if n > len(key):
        raise ValueError(f"invalid order key {key!r}")
    return key[:n]


def _check(key: str) -> None:
    if key == _SMALLEST_INTEGER or not key:
        raise ValueError(f"invalid order key {key!r}")
    integer = _integer_part(key)
    if any(c not in DIGITS for c in key) or key[len(integer) :].endswith(_ZERO):
        raise ValueError(f"invalid order key {key!r}")


def _increment(x: str) -> str | None:
    head, digits = x[0], list(x[1:])
    for i in reversed(range(len(digits))):
        d = DIGITS.index(digits[i]) + 1
        if d < len(DIGITS):
            digits[i] = DIGITS[d]
            return head + "".join(digits)
        digits[i] = _ZERO
    if head == "Z":
        return "a" + _ZERO
    if head == "z":
        return None
    head = chr(ord(head) + 1)
    if head > "a":
        digits.append(_ZERO)
    else:
        digits.pop()
    return head + "".join(digits)


def _decrement(x: str) -> str | None:
    head, digits = x[0], list(x[1:])
    for i in reversed(range(len(digits))):
        d = DIGITS.index(digits[i]) - 1
        if d >= 0:
            digits[i] = DIGITS[d]
            return head + "".join(digits)
        digits[i] = DIGITS[-1]
    if head == "a":
        return "Z" + DIGITS[-1]
    if head == "A":
        return None
    head = chr(ord(head) - 1)
    if head < "Z":
        digits.append(DIGITS[-1])
    else:
        digits.pop()
    return head + "".join(digits)


def key_between(a: str | None, b: str | None) -> str:
    """A key that sorts after ``a`` and before ``b``; None is the open end."""
    if a is not None:
        _check(a)
    if b is not None:
        _check(b)
    if a is not None and b is not None and a >= b:
        raise ValueError(f"{a!r} is not before {b!r}")
    if a is None:
        if b is None:
            return FIRST
        ib = _integer_part(b)
        if ib == _SMALLEST_INTEGER:
            return ib + _midpoint("", b[len(ib) :])
        if ib < b:
            return ib
        lower = _decrement(ib)
        if lower is None:
            raise ValueError("no key before the smallest key")
        return lower
    ia = _integer_part(a)
    fa = a[len(ia) :]
    if b is None:
        nxt = _increment(ia)
        return ia + _midpoint(fa, None) if nxt is None else nxt
    ib = _integer_part(b)
    if ia == ib:
        return ia + _midpoint(fa, b[len(ib) :])
    nxt = _increment(ia)
    if nxt is not None and nxt < b:
        return nxt
    return ia + _midpoint(fa, None)


def keys_after(a: str | None, n: int) -> list[str]:
    """``n`` increasing keys after ``a``, for numbering a list in one go."""
    keys: list[str] = []
    for _ in range(n):
        a = key_between(a, None)
        keys.append(a)
    return keys
