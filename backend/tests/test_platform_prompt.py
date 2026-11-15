from importlib import import_module

import pytest

from app.v2.db import DB
from app.v3 import prompt_composer
from app.v3.schema import ensure_schema


@pytest.fixture
def db(tmp_path):
    db = DB(str(tmp_path / "policy.db"))
    db.init()
    ensure_schema(db, seed=False)
    yield db
    db.close()


def test_platform_policy_reaches_all_roles_and_modes_and_restore(db):
    policy = import_module("app.v3.platform_prompt")
    first = policy.save(db, "Respond respectfully, keep public facts separate.", expected_version=0)
    policy.save(db, "Never claim fictional images are news photographs.", expected_version=first["version"])
    policy.restore(db, first["version"], expected_version=2)
    for mode in ("text", "call"):
        for role in ("one", "two"):
            composed = prompt_composer.compose_prompt(db, {"name": role, "persona_id": role, "language": "en"},
                                                       user_text="hi", mode=mode)
            assert "keep public facts separate" in composed.text
            assert "Never claim fictional images" not in composed.text
    assert len(policy.history(db)) == 3


def test_stale_editor_cannot_overwrite_new_platform_policy(db):
    policy = import_module("app.v3.platform_prompt")
    policy.save(db, "First", expected_version=0)
    with pytest.raises(ValueError, match="版本"):
        policy.save(db, "Stale", expected_version=0)
    assert policy.current(db)["text"] == "First"


def test_diff_and_preview_do_not_save(db):
    policy = import_module("app.v3.platform_prompt")
    policy.save(db, "First\nrule", expected_version=0)
    assert "-First" in policy.diff(db, "Second\nrule")
    assert "+Second" in policy.diff(db, "Second\nrule")
    assert policy.current(db)["version"] == 1
