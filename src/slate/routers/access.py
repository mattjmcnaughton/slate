"""Access requests: the landing page's public form, and the owner's review of it."""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response

from slate.auth import User
from slate.deps import BrowserUserDep, ContainerDep
from slate.dtos import AccessRequestIn, AccessRequestOut
from slate.services.access import TooManyRequestsError, is_owner, request_access

router = APIRouter(prefix="/api/access-requests", tags=["access"])


async def require_owner(user: BrowserUserDep, container: ContainerDep) -> User:
    if not await is_owner(container.uow_factory, user.id):
        raise HTTPException(403, "Only the owner of this Slate reviews access requests")
    return user


OwnerDep = Annotated[User, Depends(require_owner)]


@router.post(
    "",
    status_code=204,
    summary="Ask to use Slate (no sign-in). The answer is the same whether or not it is new",
)
async def create(body: AccessRequestIn, request: Request, container: ContainerDep) -> Response:
    try:
        await request_access(
            container.uow_factory,
            container.access_limiter,
            container.clock,
            address=request.client.host if request.client else "unknown",
            name=body.name,
            email=body.email,
            note=body.note,
            honeypot=body.website,
        )
    except TooManyRequestsError:
        raise HTTPException(429, "Too many requests from here. Try again in an hour.") from None
    return Response(status_code=204)


@router.get("", response_model=list[AccessRequestOut], summary="Open access requests, newest first")
async def list_open(_: OwnerDep, container: ContainerDep) -> list[AccessRequestOut]:
    async with container.uow_factory() as uow:
        rows = await uow.access_requests.list_open()
    return [AccessRequestOut.model_validate(r) for r in rows]


@router.post("/{request_id}/dismiss", status_code=204, summary="Dismiss an access request")
async def dismiss(request_id: UUID, _: OwnerDep, container: ContainerDep) -> Response:
    async with container.uow_factory() as uow:
        found = await uow.access_requests.dismiss(request_id)
        await uow.commit()
    if not found:
        raise HTTPException(404, "No open access request with that id")
    return Response(status_code=204)
