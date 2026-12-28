"""Slate as the OAuth 2.1 authorization server for its own /mcp.

Ported from aleph's ``services/oauth.py``, the pattern koach also follows (koach
ADR 0011), so Matt's apps connect the same way:

- **Clients** (claude.ai, the Claude apps, Claude Code, Amp) identify themselves
  with a Client ID Metadata Document: the ``client_id`` is an HTTPS URL serving
  the client's name and redirect URIs, fetched on each authorize request, so
  nothing is registered ahead of time.
- **Clients without a document** (Hermes, many SDK-based clients) register
  themselves (RFC 7591, ``register_client``), public clients only. Anyone can
  register, so the consent page marks the name unverified, each address may
  register ``REGISTRATIONS_PER_HOUR`` an hour, at most ``MAX_UNCLAIMED_CLIENTS``
  wait unapproved (the oldest makes room), and they expire after
  ``UNCLAIMED_CLIENT_TTL``. The first person to approve a connection claims the
  client: it is theirs from then on, listed in Settings → API keys until they
  remove it, which also ends its connections.
- **Flow:** Authorization Code with PKCE (S256 only), public clients only, one
  scope ``mcp``. The person approves in a signed-in browser on ``/connect``;
  approving stores a one-time code's digest, good for 60 seconds, at most
  ``APPROVALS_PER_HOUR`` an hour.
- **A connection is an mcp API key.** Redeeming the code creates an ``api_keys``
  row of kind ``mcp`` named after the client, whose digest is the access token's.
  It works only at /mcp, is listed in Settings → API keys, and is revoked there
  like any key, at once. It joins a named agent (``services/agents.py``): the one
  picked under "Act as" on the consent screen, else the workspace's agent for the
  same client, else a new one named after the client.
- **Tokens:** access tokens last an hour; refresh tokens rotate on every use and
  last 30 days from the last one (sliding), so an abandoned client lapses.
  Presenting a replaced refresh token, or a redeemed code again, means it leaked:
  that revokes the connection.

Tokens and codes are ``secrets.token_urlsafe(32)``, stored only as SHA-256
digests, and never logged. Access tokens carry the API key prefix, so /mcp checks
them exactly as it checks keys (``accounts.check_key``).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import secrets
import socket
import unicodedata
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from datetime import timedelta
from typing import TYPE_CHECKING, Any, Protocol
from urllib.parse import urlencode, urlsplit

import httpx

from slate.domain import ApiKey, ApiKeyKind, OAuthCode, RegisteredClient
from slate.services import agents
from slate.services.accounts import KEY_PREFIX, digest

if TYPE_CHECKING:
    from uuid import UUID

    from slate.clock import Clock
    from slate.repositories.base import UnitOfWork, UnitOfWorkFactory

SCOPE = "mcp"
# Some clients add offline_access to get a refresh token; every connection gets one.
ACCEPTED_SCOPES = frozenset({SCOPE, "offline_access"})
CODE_TTL = timedelta(seconds=60)
ACCESS_TOKEN_TTL = timedelta(hours=1)
REFRESH_TOKEN_TTL = timedelta(days=30)
REQUEST_TTL = timedelta(minutes=10)
APPROVALS_PER_HOUR = 10
MAX_METADATA_BYTES = 5 * 1024  # the CIMD draft's suggested cap
METADATA_TIMEOUT_SECONDS = 5.0
NAME_LENGTH = 60
REFRESH_PREFIX = "slate_rt_"
REGISTERED_PREFIX = "slate_client_"
REGISTRATIONS_PER_HOUR = 20  # per address
MAX_UNCLAIMED_CLIENTS = 100
UNCLAIMED_CLIENT_TTL = timedelta(hours=24)
MAX_REGISTRATION_BYTES = 16 * 1024
MAX_REDIRECT_URIS = 10
MAX_URI_LENGTH = 2000
_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


class OAuthError(Exception):
    """An RFC 6749 error: ``error`` is the code; the description is fixed text."""

    def __init__(self, error: str, description: str, status: int = 400) -> None:
        super().__init__(description)
        self.error = error
        self.description = description
        self.status = status


# --- Metadata ------------------------------------------------------------------


def protected_resource_metadata(base: str) -> dict[str, Any]:
    """RFC 9728, for /mcp."""
    return {
        "resource": f"{base}/mcp",
        "authorization_servers": [base],
        "scopes_supported": [SCOPE],
        "bearer_methods_supported": ["header"],
        "resource_name": "Slate",
    }


def authorization_server_metadata(base: str) -> dict[str, Any]:
    """RFC 8414."""
    return {
        "issuer": base,
        "authorization_endpoint": f"{base}/oauth/authorize",
        "token_endpoint": f"{base}/oauth/token",
        "registration_endpoint": f"{base}/oauth/register",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "token_endpoint_auth_methods_supported": ["none"],
        "client_id_metadata_document_supported": True,
        "scopes_supported": [SCOPE],
        "authorization_response_iss_parameter_supported": True,
    }


# --- Clients -------------------------------------------------------------------


@dataclass(frozen=True)
class ClientMetadata:
    client_id: str
    client_name: str
    redirect_uris: tuple[str, ...]
    registered: bool = False  # registered itself: its name is unverified
    owner_user_id: UUID | None = None  # a registered client someone has claimed

    @property
    def loopback_only(self) -> bool:
        """Every redirect goes to this device: any local program could claim to be
        this client, so the consent page warns (CIMD §6)."""
        return all(_is_loopback(uri) for uri in self.redirect_uris)


class MetadataFetcher(Protocol):
    """Fetches a client's metadata document; raises :class:`OAuthError`."""

    async def fetch(self, url: str) -> Mapping[str, Any]: ...


def is_client_id_url(client_id: str) -> bool:
    """An HTTPS URL with a path, no fragment and no credentials (CIMD §3)."""
    try:
        parts = urlsplit(client_id)
    except ValueError:
        return False
    return (
        parts.scheme == "https"
        and bool(parts.hostname)
        and parts.path not in ("", "/")
        and not parts.fragment
        and parts.username is None
        and parts.password is None
    )


def is_registered_client_id(client_id: str) -> bool:
    return (
        client_id.startswith(REGISTERED_PREFIX)
        and len(client_id) <= 64
        and client_id[len(REGISTERED_PREFIX) :].replace("-", "").replace("_", "").isalnum()
        and client_id.isascii()
    )


def is_client_id(client_id: str) -> bool:
    """A metadata document URL or an id Slate gave a registered client."""
    return is_client_id_url(client_id) or is_registered_client_id(client_id)


def _clean_name(value: object) -> str:
    """One line of at most ``NAME_LENGTH`` characters, without control or format
    characters such as a right-to-left override that could disguise a name."""
    if not isinstance(value, str):
        return ""
    shown = "".join(ch for ch in value if unicodedata.category(ch) not in ("Cc", "Cf"))
    return " ".join(shown.split())[:NAME_LENGTH]


async def resolve_client(
    fetcher: MetadataFetcher, uow_factory: UnitOfWorkFactory, client_id: str
) -> ClientMetadata:
    """The client a ``client_id`` names: a registered one, or a metadata URL
    checked per the CIMD draft."""
    if is_registered_client_id(client_id):
        async with uow_factory() as uow:
            registered = await uow.registered_clients.get(client_id)
        if registered is None:
            raise OAuthError("invalid_client", "unknown client")
        return ClientMetadata(
            client_id=client_id,
            client_name=registered.client_name,
            redirect_uris=tuple(registered.redirect_uris),
            registered=True,
            owner_user_id=registered.owner_user_id,
        )
    if not is_client_id_url(client_id):
        raise OAuthError("invalid_client", "client_id must be an HTTPS metadata URL")
    doc = await fetcher.fetch(client_id)
    if doc.get("client_id") != client_id:
        raise OAuthError("invalid_client", "metadata client_id does not match")
    uris = doc.get("redirect_uris")
    if not isinstance(uris, list) or not uris or not all(isinstance(u, str) for u in uris):
        raise OAuthError("invalid_client", "metadata has no redirect_uris")
    # Public clients only. A client that can also authenticate (ChatGPT prefers
    # private_key_jwt) lists what it can use and picks "none" from our metadata.
    methods = doc.get("token_endpoint_auth_methods_supported")
    if doc.get("token_endpoint_auth_method", "none") != "none" and not (
        isinstance(methods, list) and "none" in methods
    ):
        raise OAuthError("invalid_client", "only public clients are supported")
    # Web or loopback destinations only: the consent page sends the browser to the
    # approved one, and a javascript: or data: URI there would run in Slate's origin.
    safe = tuple(uri for uri in uris if _is_safe_redirect(uri))
    if not safe:
        raise OAuthError("invalid_client", "redirect_uris must be https or loopback http")
    name = _clean_name(doc.get("client_name"))
    return ClientMetadata(
        client_id=client_id,
        client_name=name or str(urlsplit(client_id).hostname),
        redirect_uris=safe,
    )


def _is_loopback(uri: str) -> bool:
    parts = urlsplit(uri)
    return parts.scheme == "http" and parts.hostname in _LOOPBACK_HOSTS


def _is_safe_redirect(uri: str) -> bool:
    """``https``, or ``http`` to this device (RFC 8252 §7.3); no fragment, and no
    credentials, which would let ``claude.ai@evil.example`` read as claude.ai."""
    try:
        parts = urlsplit(uri)
        _ = parts.port  # raises on a port that is not a number
        web = parts.scheme == "https" and bool(parts.hostname)
        return (web or _is_loopback(uri)) and not ("#" in uri or "@" in parts.netloc)
    except ValueError:
        return False


def redirect_allowed(client: ClientMetadata, redirect_uri: str) -> bool:
    """Exact match, except a loopback URI may use any port (RFC 8252 §7.3):
    Claude Code and Amp's CLI listen on an ephemeral port."""
    if not _is_safe_redirect(redirect_uri):
        return False
    if redirect_uri in client.redirect_uris:
        return True
    if not _is_loopback(redirect_uri):
        return False
    asked = urlsplit(redirect_uri)
    return any(
        _is_loopback(uri)
        and (known := urlsplit(uri)).hostname == asked.hostname
        and known.path == asked.path
        and known.query == asked.query
        for uri in client.redirect_uris
    )


def client_redirect(redirect_uri: str, params: dict[str, str]) -> str:
    joiner = "&" if urlsplit(redirect_uri).query else "?"
    return f"{redirect_uri}{joiner}{urlencode(params)}"


def pkce_matches(verifier: str, challenge: str) -> bool:
    """RFC 7636 S256: ``BASE64URL(SHA256(verifier)) == challenge``."""
    if not 43 <= len(verifier) <= 128:
        return False
    hashed = hashlib.sha256(verifier.encode("ascii", "replace")).digest()
    expected = base64.urlsafe_b64encode(hashed).rstrip(b"=").decode()
    return hmac.compare_digest(expected, challenge)


# --- Dynamic registration (RFC 7591) --------------------------------------------


def _invalid_metadata(description: str) -> OAuthError:
    return OAuthError("invalid_client_metadata", description)


def _registration(body: object) -> tuple[str, list[str]]:
    """The name and redirect URIs of a valid registration request. Metadata Slate
    does not use (logo, URIs, contacts, software ids) is ignored, not echoed."""
    if not isinstance(body, dict):
        raise _invalid_metadata("Send the client metadata as a JSON object.")
    uris = body.get("redirect_uris")
    if (
        not isinstance(uris, list)
        or not 0 < len(uris) <= MAX_REDIRECT_URIS
        or not all(isinstance(u, str) and len(u) <= MAX_URI_LENGTH for u in uris)
        or not all(_is_safe_redirect(u) for u in uris)
    ):
        raise OAuthError(
            "invalid_redirect_uri",
            f"Give 1 to {MAX_REDIRECT_URIS} redirect_uris, each https or http to a loopback "
            "address (127.0.0.1, ::1, or localhost), without a fragment or credentials.",
        )
    # RFC 7591 defaults an omitted method to client_secret_basic, but MCP clients
    # that omit it (the Python SDK) are public; Slate issues no secrets.
    if body.get("token_endpoint_auth_method", "none") != "none":
        raise _invalid_metadata("Only public clients register: token_endpoint_auth_method none.")
    grants = body.get("grant_types", ["authorization_code"])
    responses = body.get("response_types", ["code"])
    if (
        not isinstance(grants, list)
        or "authorization_code" not in grants
        or not set(grants) <= {"authorization_code", "refresh_token"}
        or not isinstance(responses, list)
        or set(responses) != {"code"}
    ):
        raise _invalid_metadata(
            "Only the authorization code flow (grant_types authorization_code and "
            "refresh_token, response_types code) is offered."
        )
    scope = body.get("scope")
    if scope is not None and (not isinstance(scope, str) or set(scope.split()) - ACCEPTED_SCOPES):
        raise _invalid_metadata(f"Only the {SCOPE} scope is offered.")
    if "client_name" in body and not isinstance(body["client_name"], str):
        raise _invalid_metadata("client_name must be a string.")
    hostname = urlsplit(uris[0]).hostname or "MCP client"
    return _clean_name(body.get("client_name")) or hostname, list(dict.fromkeys(uris))


async def register_client(
    uow: UnitOfWork, clock: Clock, body: object, *, address: str
) -> dict[str, Any]:
    """Register a public client and answer with its registration (RFC 7591 §3.2.1).
    No secret and no registration access token: there is nothing to manage later."""
    name, uris = _registration(body)
    now = clock.now()
    source = digest(address)
    if await uow.registered_clients.count_from(source, now - timedelta(hours=1)) >= (
        REGISTRATIONS_PER_HOUR
    ):
        raise OAuthError(
            "temporarily_unavailable", "Too many registrations. Try again in an hour.", 429
        )
    # Room for this one: expired and the oldest unapproved registrations go first.
    await uow.registered_clients.prune(now - UNCLAIMED_CLIENT_TTL, MAX_UNCLAIMED_CLIENTS - 1)
    client = await uow.registered_clients.add(
        RegisteredClient(
            client_id=REGISTERED_PREFIX + secrets.token_urlsafe(24),
            client_name=name,
            redirect_uris=uris,
            registered_from=source,
        )
    )
    return {
        "client_id": client.client_id,
        "client_id_issued_at": int(now.timestamp()),
        "client_name": client.client_name,
        "redirect_uris": client.redirect_uris,
        "token_endpoint_auth_method": "none",
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "scope": SCOPE,
    }


async def remove_registered_client(
    uow: UnitOfWork, clock: Clock, *, user_id: UUID, client_id: str
) -> bool:
    """Delete a person's registered client and end its connections. False when it
    is not theirs."""
    client = await uow.registered_clients.get(client_id)
    if client is None or client.owner_user_id != user_id:
        return False
    now = clock.now()
    for key in await uow.api_keys.list_for_user(user_id):
        if key.client_id == client_id and key.revoked_at is None:
            key.revoked_at = now
            await uow.api_keys.update(key)
    await uow.registered_clients.delete(client_id)
    return True


# --- Fetching client metadata (an SSRF boundary) -------------------------------

# 64:ff9b::/96, where a NAT64 gateway reaches the IPv4 address in the low bits.
_NAT64_PREFIX = int(ipaddress.IPv6Address("64:ff9b::")) >> 32


def _is_public(address: str) -> bool:
    """Globally reachable, judging also the IPv4 address an IPv4-compatible or
    NAT64 IPv6 address carries (``::127.0.0.1`` counts as global otherwise)."""
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and int(ip) >> 32 in (0, _NAT64_PREFIX):
        return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF).is_global
    return ip.is_global


Resolver = Callable[[str, int], Awaitable[list[str]]]


async def _resolve(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


class HttpMetadataFetcher:
    """Fetches metadata over HTTPS from public addresses only.

    The host is resolved once, every address must be public, and the request
    connects to that checked address, so DNS cannot answer differently between
    the check and the connection (rebinding). TLS still verifies the real
    hostname (SNI), and ``Host`` names it. No redirects, 5 KB, 5 seconds.
    """

    def __init__(
        self, resolve: Resolver = _resolve, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._resolve = resolve
        self._transport = transport

    async def fetch(self, url: str) -> Mapping[str, Any]:
        parts = urlsplit(url)
        host = parts.hostname or ""
        port = parts.port or 443
        try:
            addresses = await self._resolve(host, port)
        except OSError as exc:
            raise OAuthError("invalid_client", "metadata host not found") from exc
        if not addresses or not all(map(_is_public, addresses)):
            raise OAuthError("invalid_client", "metadata host is not public")
        pinned = ipaddress.ip_address(addresses[0])
        netloc = f"[{pinned}]" if pinned.version == 6 else str(pinned)
        target = parts._replace(netloc=f"{netloc}:{port}").geturl()
        try:
            async with (
                httpx.AsyncClient(
                    timeout=METADATA_TIMEOUT_SECONDS,
                    follow_redirects=False,
                    transport=self._transport,
                ) as client,
                client.stream(
                    "GET",
                    target,
                    headers={"Accept": "application/json", "Host": parts.netloc},
                    extensions={"sni_hostname": host},
                ) as response,
            ):
                response.raise_for_status()
                body = b""
                async for chunk in response.aiter_bytes():
                    body += chunk
                    if len(body) > MAX_METADATA_BYTES:
                        raise OAuthError("invalid_client", "metadata is too large")
            doc = httpx.Response(200, content=body).json()
        except (httpx.HTTPError, ValueError) as exc:
            raise OAuthError("invalid_client", "metadata could not be fetched") from exc
        if not isinstance(doc, dict):
            raise OAuthError("invalid_client", "metadata is not a JSON object")
        return doc


# --- Codes and tokens ----------------------------------------------------------


@dataclass(frozen=True)
class TokenSet:
    access_token: str
    refresh_token: str
    expires_in: int

    def response(self) -> dict[str, Any]:
        return {
            "access_token": self.access_token,
            "token_type": "Bearer",
            "expires_in": self.expires_in,
            "refresh_token": self.refresh_token,
            "scope": SCOPE,
        }


def _new_tokens() -> tuple[str, str]:
    return KEY_PREFIX + secrets.token_urlsafe(32), REFRESH_PREFIX + secrets.token_urlsafe(32)


async def approve(
    uow: UnitOfWork,
    clock: Clock,
    *,
    user_id: UUID,
    workspace_id: UUID,
    client_id: str,
    client_name: str,
    redirect_uri: str,
    code_challenge: str,
    agent_id: UUID | None = None,
    agent_name: str | None = None,
) -> str:
    """Record the person's approval and return a one-time code. ``agent_id`` or
    ``agent_name`` is their "Act as" choice; neither means the default agent."""
    now = clock.now()
    if await uow.oauth_codes.count_since(user_id, now - timedelta(hours=1)) >= APPROVALS_PER_HOUR:
        raise OAuthError("rate_limited", "Too many apps connected in the last hour.", 429)
    if is_registered_client_id(client_id) and not await uow.registered_clients.claim(
        client_id, user_id, now
    ):
        raise OAuthError("invalid_client", "The app's registration is gone.", 410)
    code = secrets.token_urlsafe(32)
    await uow.oauth_codes.add(
        OAuthCode(
            code_digest=digest(code),
            user_id=user_id,
            workspace_id=workspace_id,
            client_id=client_id,
            client_name=client_name,
            redirect_uri=redirect_uri,
            code_challenge=code_challenge,
            expires_at=now + CODE_TTL,
            agent_id=agent_id,
            agent_name=agents.clean_name(agent_name) if agent_name else None,
        )
    )
    return code


def _invalid_grant() -> OAuthError:
    return OAuthError("invalid_grant", "The grant is invalid, expired, or used.")


async def exchange_code(
    uow_factory: UnitOfWorkFactory,
    clock: Clock,
    *,
    code: str,
    client_id: str,
    redirect_uri: str,
    code_verifier: str,
) -> TokenSet:
    """Redeem a code once for a new connection's tokens, joined to its agent.
    Commits what it spends or revokes even when the request fails."""
    now = clock.now()
    async with uow_factory() as uow:
        grant = await uow.oauth_codes.redeem(digest(code), now)
        if grant is None:
            # A second redemption means the code leaked: revoke what it issued.
            spent = await uow.oauth_codes.get_by_digest(digest(code))
            if spent is not None and spent.api_key_id is not None:
                for key in await uow.api_keys.list_for_user(spent.user_id):
                    if key.id == spent.api_key_id and key.revoked_at is None:
                        key.revoked_at = now
                        await uow.api_keys.update(key)
            await uow.commit()
            raise _invalid_grant()
        await uow.commit()  # the code is spent from here on, whatever the outcome
    if (
        client_id != grant.client_id
        or redirect_uri != grant.redirect_uri
        or not pkce_matches(code_verifier, grant.code_challenge)
    ):
        raise _invalid_grant()
    access, refresh = _new_tokens()
    async with uow_factory(grant.workspace_id) as uow:
        agent = await agents.join(
            uow,
            client_id=grant.client_id,
            default_name=grant.client_name,
            agent_id=grant.agent_id,
            agent_name=grant.agent_name,
        )
        key = await uow.api_keys.add(
            ApiKey(
                user_id=grant.user_id,
                workspace_id=grant.workspace_id,
                name=grant.client_name,
                digest=digest(access),
                kind=ApiKeyKind.MCP,
                client_id=grant.client_id,
                expires_at=now + ACCESS_TOKEN_TTL,
                refresh_digest=digest(refresh),
                refresh_expires_at=now + REFRESH_TOKEN_TTL,
                agent_id=agent.id,
            )
        )
        await uow.oauth_codes.link(grant.id, key.id)
        await uow.commit()
    return TokenSet(access, refresh, int(ACCESS_TOKEN_TTL.total_seconds()))


async def refresh(uow: UnitOfWork, clock: Clock, *, refresh_token: str, client_id: str) -> TokenSet:
    """Rotate a connection's tokens; a replaced refresh token revokes it."""
    now = clock.now()
    access, new_refresh = _new_tokens()
    key = await uow.api_keys.rotate(
        digest(refresh_token),
        client_id,
        now,
        digest=digest(access),
        new_refresh_digest=digest(new_refresh),
        expires_at=now + ACCESS_TOKEN_TTL,
        refresh_expires_at=now + REFRESH_TOKEN_TTL,
    )
    if key is None:
        await uow.api_keys.revoke_by_previous_refresh(digest(refresh_token), now)
        await uow.commit()
        raise _invalid_grant()
    await uow.commit()
    return TokenSet(access, new_refresh, int(ACCESS_TOKEN_TTL.total_seconds()))
