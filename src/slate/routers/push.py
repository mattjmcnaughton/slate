"""Notifications: this browser's push subscription, and a test notification.

Browser sessions only: a key cannot register a device or send to one. The
endpoint travels in request bodies, never in a URL, so it stays out of access logs.
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Response

from slate.deps import BrowserUserDep, ContainerDep
from slate.dtos import PushConfigOut, PushEndpointIn, PushSubscriptionIn, PushTestOut
from slate.services.push import PushMessage, is_allowed_endpoint, subscription_keys
from slate.services.reminders import register_device, send_to_user

router = APIRouter(prefix="/api/push", tags=["notifications"])


@router.get(
    "/config",
    response_model=PushConfigOut,
    summary="Push settings: the key browsers subscribe with; 404 when notifications are off",
)
async def push_config(_: BrowserUserDep, container: ContainerDep) -> PushConfigOut:
    if container.push_sender.public_key is None:
        raise HTTPException(404, "Notifications are not configured")
    return PushConfigOut(public_key=container.push_sender.public_key)


@router.put(
    "/devices",
    status_code=204,
    summary="Save this browser's push subscription, where reminders go",
)
async def save_device(
    body: PushSubscriptionIn, user: BrowserUserDep, container: ContainerDep
) -> Response:
    if not is_allowed_endpoint(body.endpoint):
        raise HTTPException(422, "The push endpoint is not on a known push service")
    try:
        subscription_keys(body.keys.p256dh, body.keys.auth)
    except ValueError:
        raise HTTPException(422, "The subscription keys are not valid") from None
    await register_device(
        container,
        user.id,
        {"endpoint": body.endpoint, "p256dh": body.keys.p256dh, "auth": body.keys.auth},
    )
    return Response(status_code=204)


@router.post(
    "/devices/remove",
    status_code=204,
    summary="Stop sending reminders to this browser",
)
async def remove_device(
    body: PushEndpointIn, user: BrowserUserDep, container: ContainerDep
) -> Response:
    async with container.uow_factory() as uow:
        await uow.push_devices.delete_endpoint(user.id, body.endpoint)
        await uow.commit()
    return Response(status_code=204)


@router.post(
    "/test",
    response_model=PushTestOut,
    summary="Send a test notification to each of your devices",
)
async def send_test(user: BrowserUserDep, container: ContainerDep) -> PushTestOut:
    async with container.uow_factory() as uow:
        devices = await send_to_user(
            container,
            uow,
            user.id,
            PushMessage(body="Notifications are on. Reminders will look like this.", tag="test"),
        )
        await uow.commit()
    return PushTestOut(devices=devices)
