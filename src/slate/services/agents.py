"""Named agents: the identities MCP connections act as.

Every mcp key (an OAuth connection or a key made in Settings) joins an ``Agent``,
and everything it changes is attributed to that agent. Items can be assigned to an
agent, so it can work its own queue (``my_queue``, ``claim``). Reconnecting the
same client joins the same agent unless the person picks another on the consent
screen, so the queue and history survive a new sign-in. Agents and connections
can be renamed; agents are never deleted.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

from slate.domain import Agent, AgentMode, ApiKey, ApiKeyKind, TaskFilter

if TYPE_CHECKING:
    from uuid import UUID

    from slate.repositories.base import UnitOfWork

NAME_LENGTH = 120


def clean_name(name: str) -> str:
    return " ".join(name.split())[:NAME_LENGTH]


def client_host(client_id: str | None) -> str | None:
    return (urlsplit(client_id).netloc or None) if client_id else None


async def join(
    uow: UnitOfWork,
    *,
    client_id: str | None,
    default_name: str,
    agent_id: UUID | None = None,
    agent_name: str | None = None,
) -> Agent:
    """The agent a new connection acts as, in this order: the agent the person
    chose (``agent_id``), a new agent with the name they typed (``agent_name``),
    the workspace's agent for this client, or a new agent named ``default_name``.

    An agent without a client takes this one's ``client_id`` when no other agent
    has it, so the next connection of the same client joins it by default.
    """
    if agent_id is not None and (agent := await uow.agents.get(agent_id)) is not None:
        if (
            client_id
            and agent.client_id is None
            and not await uow.agents.get_by_client_id(client_id)
        ):
            agent.client_id = client_id
            agent = await uow.agents.update(agent)
        return agent
    if agent_name and clean_name(agent_name):
        taken = client_id is not None and await uow.agents.get_by_client_id(client_id) is not None
        return await uow.agents.add(
            Agent(name=clean_name(agent_name), client_id=None if taken else client_id)
        )
    if client_id and (existing := await uow.agents.get_by_client_id(client_id)) is not None:
        return existing
    name = clean_name(default_name) or "Agent"
    return await uow.agents.add(Agent(name=name, client_id=client_id))


@dataclass(frozen=True)
class AgentSummary:
    agent: Agent
    connections: list[ApiKey]  # newest first, revoked included
    open_assigned: int


async def list_agents(uow: UnitOfWork, user_id: UUID) -> list[AgentSummary]:
    """The workspace's agents with their connections and open assigned items."""
    keys = [
        k
        for k in await uow.api_keys.list_for_user(user_id)
        if k.kind == ApiKeyKind.MCP and k.agent_id and k.workspace_id == uow.workspace_id
    ]
    counts: dict[UUID, int] = {}
    for task in await uow.tasks.list(TaskFilter()):
        if task.assignee_agent_id is not None:
            counts[task.assignee_agent_id] = counts.get(task.assignee_agent_id, 0) + 1
    return [
        AgentSummary(
            agent=a,
            connections=[k for k in keys if k.agent_id == a.id],
            open_assigned=counts.get(a.id, 0),
        )
        for a in await uow.agents.list()
    ]


async def change(
    uow: UnitOfWork, agent_id: UUID, *, name: str | None = None, mode: AgentMode | None = None
) -> Agent | None:
    """Rename an agent or change its mode; unsent ones stay."""
    agent = await uow.agents.get(agent_id)
    if agent is None or (name is not None and not clean_name(name)):
        return None
    if name is not None:
        agent.name = clean_name(name)
    if mode is not None:
        agent.mode = mode
    return await uow.agents.update(agent)
