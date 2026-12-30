"""Access requests: signed-out visitors ask to use Slate, and the owner reviews them.

The request form is public, so it is kept cheap to abuse:

- A hidden ``website`` field that people never see; a form that fills it is a bot,
  and is answered as if it worked so the bot learns nothing.
- Per-address and site-wide limits per hour, held in memory (one process serves Slate).
- A cap on stored requests, so a flood cannot grow the table without bound.
- One request per email address; asking again changes nothing, and the answer is the
  same either way, so the form does not reveal who already asked.

Requests admit nobody. The owner, the deployment's first account, sees them in
Settings and lets someone in by adding their email to ``SLATE_ALLOWED_EMAILS``.
"""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import timedelta
from typing import TYPE_CHECKING

import structlog

from slate.domain import AccessRequest

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from slate.clock import Clock
    from slate.repositories.base import UnitOfWorkFactory

log = structlog.get_logger(__name__)

WINDOW = timedelta(hours=1)
PER_ADDRESS = 3
SITE_WIDE = 30
MAX_STORED = 500
# Forget addresses past this many, oldest window first, so the limiter itself stays small.
MAX_ADDRESSES = 10_000


@dataclass
class AccessLimiter:
    """Sliding one-hour windows per client address and for the whole site."""

    per_address: int = PER_ADDRESS
    site_wide: int = SITE_WIDE
    _by_address: dict[str, deque[datetime]] = field(default_factory=lambda: defaultdict(deque))
    _site: deque[datetime] = field(default_factory=deque)

    def allow(self, address: str, now: datetime) -> bool:
        cutoff = now - WINDOW
        for q in (self._site, self._by_address[address]):
            while q and q[0] <= cutoff:
                q.popleft()
        mine = self._by_address[address]
        if len(mine) >= self.per_address or len(self._site) >= self.site_wide:
            return False
        mine.append(now)
        self._site.append(now)
        if len(self._by_address) > MAX_ADDRESSES:
            stale = [a for a, q in self._by_address.items() if not q or q[-1] <= cutoff]
            for a in stale or list(self._by_address)[: len(self._by_address) // 2]:
                del self._by_address[a]
        return True


class TooManyRequestsError(Exception):
    pass


async def request_access(
    uow_factory: UnitOfWorkFactory,
    limiter: AccessLimiter,
    clock: Clock,
    *,
    address: str,
    name: str,
    email: str,
    note: str,
    honeypot: str = "",
) -> None:
    """Store a request, or quietly drop it. Raises ``TooManyRequestsError`` past the limits."""
    if honeypot:
        log.info("access_request_dropped", reason="honeypot")
        return
    if not limiter.allow(address, clock.now()):
        raise TooManyRequestsError
    async with uow_factory() as uow:
        if await uow.access_requests.count() >= MAX_STORED:
            log.warning("access_request_dropped", reason="full")
            return
        stored = await uow.access_requests.add(
            AccessRequest(name=name.strip(), email=email.strip().lower(), note=note.strip())
        )
        await uow.commit()
    log.info("access_request_received", stored=stored)


async def is_owner(uow_factory: UnitOfWorkFactory, user_id: UUID) -> bool:
    """Whether this account set up the deployment, and so reviews access requests."""
    async with uow_factory() as uow:
        first = await uow.users.first()
    return first is not None and first.id == user_id
