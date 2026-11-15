"""Per-task model selection over the existing client and same-model resource pool."""
from __future__ import annotations

import copy
import os

ROLES = frozenset({"writer", "planner", "reviewer", "vision"})


def model_for(llm, role: str) -> str:
    if role not in ROLES:
        raise ValueError(f"Unknown character model role: {role}")
    explicit = os.getenv(f"SE_CHARACTER_{role.upper()}_MODEL", "").strip()
    if explicit:
        return explicit
    if role == "vision":
        return ""  # Text-only service availability never establishes vision capability.
    return os.getenv("SE_CHARACTER_WRITER_MODEL", "").strip() or str(getattr(getattr(llm, "cfg", None), "model", "") or "")


class RoleClient:
    def __init__(self, llm, role: str):
        self.parent = llm
        self.role = role
        self.model = model_for(llm, role)

    @property
    def uses_mock(self):
        return bool(getattr(self.parent, "uses_mock", False))

    async def complete_json(self, messages, **kwargs):
        if self.model:
            kwargs["model"] = self.model
        return await self.parent.complete_json(messages, **kwargs)

    async def stream_chat(self, messages, **kwargs):
        client = self.parent
        cfg = getattr(client, "cfg", None)
        if self.model and cfg is not None and self.model != cfg.model:
            # Request-scoped view: do not mutate global runtime configuration or
            # rebuild pooled transports. ProviderPool still leases by exact model.
            client = copy.copy(client)
            client.cfg = cfg.model_copy(update={"model": self.model})
        async for delta in client.stream_chat(messages, **kwargs):
            yield delta


def for_role(llm, role: str) -> RoleClient:
    return RoleClient(llm, role)
