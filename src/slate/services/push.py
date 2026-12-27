"""Web Push: VAPID keys, the endpoint allowlist, payload encryption, and the sender.

Ported from koach (``domain/push.py`` and ``services/push.py``), which ported it
from aleph. No Web Push library: about 150 lines over ``cryptography`` and
``httpx``, which Slate already has.

- RFC 8291: each payload is encrypted to the browser's own keys, so the push
  service (Apple's, for an iPhone) cannot read a task's title.
- RFC 8292: VAPID identifies Slate to the push service with an ES256 key whose
  private half is the ``VAPID_PRIVATE_KEY`` secret.

The sender posts once and never follows a redirect: a reminder is sent at most
once. 201 is ``delivered`` (accepted by the push service, not proof the phone
showed it); 404 or 410 is ``gone`` (the caller deletes the device); anything else
is ``error``. Without a key the sender is ``NullPushSender`` (``disabled``).

Endpoints are capabilities: they never reach a log. HTTPX's own request log line
has its URL redacted below.

``python -m slate.services.push`` prints a new private key for ``VAPID_PRIVATE_KEY``.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Protocol
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from slate.domain import PushDevice

# The browsers' push services Slate posts to. An endpoint is a URL the browser
# gives us; without this list a stored endpoint could point Slate anywhere.
PROVIDER_HOSTS = (
    "push.apple.com",
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "notify.windows.com",
)
# How long a push service keeps trying to reach a phone that is off.
TTL = 2 * 3600


# --- keys and encryption (pure) ----------------------------------------------------


def encode_key(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def decode_key(value: str) -> bytes:
    """Canonical base64url, with or without padding; anything else is refused."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+={0,2}", value):
        raise ValueError("not a base64url key")
    bare = value.rstrip("=")
    raw = base64.b64decode(bare + "=" * (-len(bare) % 4), altchars=b"-_", validate=True)
    if encode_key(raw) != bare:
        raise ValueError("not a canonical base64url key")
    return raw


def public_bytes(key: ec.EllipticCurvePublicKey) -> bytes:
    return key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )


def subscription_keys(p256dh: str, auth: str) -> tuple[bytes, bytes]:
    """A subscription's P-256 public key and 16-byte auth secret, checked."""
    public, secret = decode_key(p256dh), decode_key(auth)
    if len(public) != 65 or public[0] != 4 or len(secret) != 16:
        raise ValueError("expected an uncompressed P-256 key and a 16-byte secret")
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
    return public, secret


def load_private_key(value: str) -> ec.EllipticCurvePrivateKey:
    """A VAPID private key: the 32-byte P-256 scalar in base64url."""
    raw = decode_key(value)
    if len(raw) != 32:
        raise ValueError("VAPID_PRIVATE_KEY is not a 32-byte P-256 key")
    return ec.derive_private_key(int.from_bytes(raw), ec.SECP256R1())


def new_private_key() -> str:
    """A fresh VAPID private key, for ``VAPID_PRIVATE_KEY``."""
    key = ec.generate_private_key(ec.SECP256R1())
    return encode_key(key.private_numbers().private_value.to_bytes(32))


def is_allowed_endpoint(url: str) -> bool:
    """HTTPS on a known push service, with no credentials, port, or fragment.

    Characters parsers disagree on are refused before parsing.
    """
    if not url or len(url) > 2048 or re.search(r"[\s\\\x00-\x1f\x7f]", url):
        return False
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    host = parsed.hostname or ""
    return (
        parsed.scheme == "https"
        and parsed.netloc.lower() == host
        and not parsed.fragment
        and bool(parsed.path)
        and all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]*[a-z0-9])?", label) for label in host.split(".")
        )
        and any(host == h or host.endswith("." + h) for h in PROVIDER_HOSTS)
    )


def encrypt_payload(
    payload: bytes,
    public: bytes,
    auth: bytes,
    *,
    private_key: ec.EllipticCurvePrivateKey | None = None,
    salt: bytes | None = None,
) -> bytes:
    """One ``aes128gcm`` record (RFC 8291 3.4 and 4, RFC 8188 2).

    ``private_key`` and ``salt`` are only given by the test of RFC 8291's
    Appendix A; every send makes a fresh ephemeral key and salt.
    """
    if len(payload) > 3993:
        raise ValueError("the payload is over one Web Push record")
    private_key = private_key or ec.generate_private_key(ec.SECP256R1())
    salt = salt if salt is not None else os.urandom(16)
    if len(salt) != 16 or len(auth) != 16:
        raise ValueError("the salt and auth secret are 16 bytes")
    sender_public = public_bytes(private_key.public_key())
    receiver = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), public)
    shared = private_key.exchange(ec.ECDH(), receiver)

    def hkdf(salt: bytes, info: bytes, length: int, ikm: bytes) -> bytes:
        return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)

    ikm = hkdf(auth, b"WebPush: info\0" + public + sender_public, 32, shared)
    cek = hkdf(salt, b"Content-Encoding: aes128gcm\0", 16, ikm)
    nonce = hkdf(salt, b"Content-Encoding: nonce\0", 12, ikm)
    return (
        salt
        + (4096).to_bytes(4)
        + bytes([65])
        + sender_public
        + AESGCM(cek).encrypt(nonce, payload + b"\x02", None)
    )


def vapid_token(key: ec.EllipticCurvePrivateKey, audience: str, subject: str, expiry: int) -> str:
    """An ES256 JWT (RFC 7515/7518) naming the push service and Slate's origin."""

    def part(value: dict[str, Any]) -> str:
        return encode_key(json.dumps(value, separators=(",", ":")).encode())

    header = part({"typ": "JWT", "alg": "ES256"})
    signing_input = f"{header}.{part({'aud': audience, 'exp': expiry, 'sub': subject})}"
    r, s = decode_dss_signature(key.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
    return f"{signing_input}.{encode_key(r.to_bytes(32) + s.to_bytes(32))}"


# --- messages and the sender -----------------------------------------------------


@dataclass(frozen=True)
class PushMessage:
    """One notification: its lock-screen text and where a tap goes (a path in Slate)."""

    body: str
    tag: str
    target: str = "/today"
    title: str = "Slate"

    def payload(self, origin: str) -> dict[str, Any]:
        """The declarative Web Push format, which the service worker also reads."""
        return {
            "web_push": 8030,
            "notification": {
                "title": self.title,
                "body": self.body[:500],
                "navigate": origin.rstrip("/") + self.target,
                "tag": self.tag,
                "lang": "en",
            },
        }


class PushResult(StrEnum):
    DELIVERED = "delivered"
    GONE = "gone"
    ERROR = "error"
    DISABLED = "disabled"


class PushSender(Protocol):
    # The key browsers subscribe with; None when nothing is sent.
    public_key: str | None

    async def send(self, device: PushDevice, message: PushMessage) -> PushResult: ...


class NullPushSender:
    """No VAPID key: nothing is sent."""

    public_key: str | None = None

    async def send(self, device: PushDevice, message: PushMessage) -> PushResult:
        return PushResult.DISABLED


class _RedactPushURL(logging.Filter):
    """HTTPX logs each request's URL; a push endpoint's is redacted."""

    def filter(self, record: logging.LogRecord) -> bool:
        if (
            record.msg == 'HTTP Request: %s %s "%s %d %s"'
            and isinstance(record.args, tuple)
            and len(record.args) == 5
            and is_allowed_endpoint(str(record.args[1]))
        ):
            record.args = (record.args[0], "[push endpoint]", *record.args[2:])
        return True


logging.getLogger("httpx").addFilter(_RedactPushURL())


class WebPushSender:
    def __init__(
        self,
        private_key: str,
        origin: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._key = load_private_key(private_key)
        self.public_key: str | None = encode_key(public_bytes(self._key.public_key()))
        self._origin = origin.rstrip("/")
        self._transport = transport
        self._clock = clock
        self._tokens: dict[str, tuple[int, str]] = {}

    def _token(self, audience: str) -> str:
        """A VAPID JWT for one push service, kept until an hour before it expires."""
        now = int(self._clock())
        cached = self._tokens.get(audience)
        if cached is not None and cached[0] - now > 3600:
            return cached[1]
        expiry = now + 12 * 3600
        token = vapid_token(self._key, audience, self._origin, expiry)
        self._tokens[audience] = expiry, token
        return token

    async def send(self, device: PushDevice, message: PushMessage) -> PushResult:
        # Stored data is checked again before any crypto or network.
        if not is_allowed_endpoint(device.endpoint):
            return PushResult.ERROR
        try:
            public, auth = subscription_keys(device.p256dh, device.auth)
            payload = json.dumps(
                message.payload(self._origin), ensure_ascii=False, separators=(",", ":")
            ).encode()
            audience = f"https://{urlsplit(device.endpoint).hostname}"
            topic = hashlib.sha256(message.tag.encode()).digest()[:24]
            async with httpx.AsyncClient(transport=self._transport, trust_env=False) as client:
                response = await client.post(
                    device.endpoint,
                    content=encrypt_payload(payload, public, auth),
                    headers={
                        "Authorization": f"vapid t={self._token(audience)}, k={self.public_key}",
                        "Content-Encoding": "aes128gcm",
                        "Content-Type": "application/octet-stream",
                        "TTL": str(TTL),
                        "Urgency": "normal",
                        # A later notification with the same tag replaces this one.
                        "Topic": encode_key(topic),
                    },
                    follow_redirects=False,
                    timeout=10,
                )
        except (ValueError, httpx.HTTPError):
            # Never logged: an HTTP error's text holds the endpoint.
            return PushResult.ERROR
        if response.status_code == 201:
            return PushResult.DELIVERED
        if response.status_code in (404, 410):
            return PushResult.GONE
        return PushResult.ERROR


def make_sender(private_key: str, origin: str) -> PushSender:
    """The sender ``VAPID_PRIVATE_KEY`` makes; ``NullPushSender`` without one."""
    return WebPushSender(private_key, origin) if private_key and origin else NullPushSender()


if __name__ == "__main__":
    print(new_private_key())
