"""Web Push against independent expectations, as koach and aleph test it.

RFC 8291 Appendix A's published ciphertext, a VAPID signature checked with
cryptography's ECDSA directly, and the endpoint allowlist.
"""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from slate.domain import PushDevice
from slate.services.push import (
    NullPushSender,
    PushMessage,
    PushResult,
    WebPushSender,
    decode_key,
    encode_key,
    encrypt_payload,
    is_allowed_endpoint,
)

PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"
RECEIVER = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"
AUTH = "BTBZMqHH6r4Tts7J_aSIgg"
ORIGIN = "https://slate.example.test"
MESSAGE = PushMessage(body="Call the plumber", tag="t1")


def _device(endpoint: str = "https://web.push.apple.com/subscription") -> PushDevice:
    return PushDevice(user_id=uuid4(), endpoint=endpoint, p256dh=RECEIVER, auth=AUTH)


@pytest.mark.parametrize(
    "url",
    [
        "https://web.push.apple.com/x",
        "https://fcm.googleapis.com/fcm/send/x",
        "https://updates.push.services.mozilla.com/wpush/v2/x",
    ],
)
def test_push_services_are_allowed(url):
    assert is_allowed_endpoint(url)


@pytest.mark.parametrize(
    "url",
    [
        "http://web.push.apple.com/x",
        "https://evilpush.apple.com/x",
        "https://fcm.googleapis.com.evil.example/x",
        "https://web.push.apple.com:443/x",
        "https://user" + "@web.push.apple.com/x",
        "https://127.0.0.1/x",
        "https://web.push.apple.com\\@evil.example/x",
        "https://web.push.apple.com",
    ],
)
def test_anything_else_is_refused(url):
    assert not is_allowed_endpoint(url)


def test_rfc8291_appendix_a():
    # The RFC's own inputs and ciphertext, not a round trip through our code.
    sender = ec.derive_private_key(int.from_bytes(decode_key(PRIVATE)), ec.SECP256R1())
    encrypted = encrypt_payload(
        b"When I grow up, I want to be a watermelon",
        decode_key(RECEIVER),
        decode_key(AUTH),
        private_key=sender,
        salt=decode_key("DGv6ra1nlYgDCS1FRnbzlw"),
    )
    assert encrypted == decode_key(
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6"
        "e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3o"
        "ZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    )


@pytest.mark.parametrize(
    ("status", "result"),
    [
        (201, PushResult.DELIVERED),
        (404, PushResult.GONE),
        (410, PushResult.GONE),
        (307, PushResult.ERROR),
        (500, PushResult.ERROR),
    ],
)
async def test_one_signed_encrypted_post_and_its_answer(status, result):
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(status, headers={"Location": "http://127.0.0.1/x"})

    sender = WebPushSender(
        PRIVATE, ORIGIN, transport=httpx.MockTransport(respond), clock=lambda: 1000
    )
    assert await sender.send(_device(), MESSAGE) == result
    # No redirect followed and no retry.
    assert len(requests) == 1
    request = requests[0]
    assert request.headers["TTL"] == "7200"
    assert request.headers["Content-Encoding"] == "aes128gcm"
    token, key = request.headers["Authorization"].removeprefix("vapid t=").split(", k=")
    header, claims, signature = token.split(".")
    assert json.loads(decode_key(header))["alg"] == "ES256"
    assert json.loads(decode_key(claims)) == {
        "aud": "https://web.push.apple.com",
        "sub": ORIGIN,
        "exp": 1000 + 12 * 3600,
    }
    # Verified with cryptography's ECDSA over the raw r||s signature (RFC 7518 3.4).
    raw = decode_key(signature)
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), decode_key(key)).verify(
        encode_dss_signature(int.from_bytes(raw[:32]), int.from_bytes(raw[32:])),
        f"{header}.{claims}".encode(),
        ec.ECDSA(hashes.SHA256()),
    )
    # One aes128gcm record, rs 4096, with a fresh ephemeral key rather than VAPID's.
    assert request.content[16:21] == b"\0\0\x10\0\x41"
    assert request.content[21:86] != decode_key(key)


async def test_a_bad_stored_device_or_no_key_never_reaches_the_network():
    def refuse(request):
        pytest.fail("network attempted")

    sender = WebPushSender(PRIVATE, ORIGIN, transport=httpx.MockTransport(refuse))
    assert await sender.send(_device("https://evilpush.apple.com/x"), MESSAGE) == PushResult.ERROR
    broken = _device()
    broken.p256dh = encode_key(b"\x04" + b"\0" * 64)
    assert await sender.send(broken, MESSAGE) == PushResult.ERROR
    assert await NullPushSender().send(_device(), MESSAGE) == PushResult.DISABLED
