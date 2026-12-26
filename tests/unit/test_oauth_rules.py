"""The security boundaries of MCP OAuth that the app-level tests fake out."""

from __future__ import annotations

import pytest

from slate.services.oauth import (
    ClientMetadata,
    HttpMetadataFetcher,
    OAuthError,
    _is_public,
    redirect_allowed,
)


@pytest.mark.parametrize(
    ("address", "public"),
    [
        ("8.8.8.8", True),
        ("127.0.0.1", False),
        ("10.1.2.3", False),
        ("169.254.169.254", False),  # cloud metadata
        ("::1", False),
        ("::127.0.0.1", False),  # IPv4-compatible loopback
        ("64:ff9b::a00:1", False),  # NAT64 to 10.0.0.1
        ("64:ff9b::808:808", True),  # NAT64 to 8.8.8.8
    ],
)
def test_metadata_is_fetched_only_from_public_addresses(address, public):
    assert _is_public(address) is public


async def test_a_client_id_resolving_to_a_private_address_is_refused_before_connecting():
    async def resolve(host: str, port: int) -> list[str]:
        return ["8.8.8.8", "10.0.0.5"]  # one private address is enough to refuse

    with pytest.raises(OAuthError, match="not public"):
        await HttpMetadataFetcher(resolve=resolve).fetch("https://rebind.example/c.json")


def test_redirects_match_exactly_except_a_loopback_port():
    client = ClientMetadata(
        "https://c.example/c.json",
        "C",
        ("https://claude.ai/cb", "http://127.0.0.1/cb"),
    )
    assert redirect_allowed(client, "https://claude.ai/cb")
    assert redirect_allowed(client, "http://127.0.0.1:53682/cb")
    assert not redirect_allowed(client, "http://127.0.0.1:53682/other")
    assert not redirect_allowed(client, "https://claude.ai/cb/../evil")
    assert not redirect_allowed(client, "https://claude.ai@evil.example/cb")
    assert not redirect_allowed(client, "https://claude.ai/cb#frag")
