"""Workshop is the production identity authority; legacy is fixture-only opt-in."""
import os


def legacy_creation_enabled():
    return (os.getenv('SE_ALLOW_LEGACY_ROLE_CREATION','0').lower() in ('1','true','yes')
            and os.getenv('SE_WORLD_GEN','workshop').lower() in ('seed','llm'))
