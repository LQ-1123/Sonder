"""Unheard speech reserves details without making them character memories."""
import importlib
import importlib.util
from datetime import datetime, timedelta, timezone

import pytest

from app.v2.db import DB
from app.v3 import character_memory
from app.v3.schema import ensure_schema

NOW = datetime(2026, 11, 14, 8, tzinfo=timezone.utc)
PERSONA = {"id": "p_mara", "nickname": "Mara"}


@pytest.fixture
def db(tmp_path):
    value = DB(str(tmp_path / "reservations.db"))
    value.init()
    ensure_schema(value, seed=False)
    value.conn.execute("INSERT INTO personas(id,nickname) VALUES ('p_mara','Mara')")
    value.conn.commit()
    yield value
    value.close()


def api():
    assert importlib.util.find_spec("app.v3.character_reservations"), "speech detail reservation API is missing"
    return importlib.import_module("app.v3.character_reservations")


def fact(value="I made cinnamon tea"):
    return {"key": "drink", "value": value, "kind": "detail", "scope": "character"}


def test_unplayed_speech_detail_is_reserved_but_not_remembered(db):
    module = api()
    assert module.reserve_details(db, PERSONA, [fact()], reservation_id="call:a:one", user_id="a", now=NOW)
    assert character_memory.context_for(db, "p_mara", now=NOW)["facts"] == []
    assert not module.reserve_details(db, PERSONA, [fact("I made mint tea")],
                                      reservation_id="call:b:one", user_id="b", now=NOW)
    assert not character_memory.validate_details(db, PERSONA, [fact("I made mint tea")], user_id="b", now=NOW)


def test_own_reservation_allows_played_fact_commit_and_release(db):
    module = api()
    assert module.reserve_details(db, PERSONA, [fact()], reservation_id="call:a:one", user_id="a", now=NOW)
    assert character_memory.commit_details(db, PERSONA, [fact()], source_ref="call:a:one",
        source_text="I made cinnamon tea.", user_id="a", now=NOW, reservation_id="call:a:one")
    module.release_details(db, "call:a:one")
    assert character_memory.context_for(db, "p_mara", now=NOW)["facts"][0]["value"] == "I made cinnamon tea"


def test_cancelled_or_expired_reservations_do_not_block_later_details(db):
    module = api()
    assert module.reserve_details(db, PERSONA, [fact()], reservation_id="call:a:one", user_id="a", now=NOW)
    module.release_details(db, "call:a:one")
    assert module.reserve_details(db, PERSONA, [fact("I made mint tea")],
                                  reservation_id="call:b:one", user_id="b", now=NOW)
    assert module.reserve_details(db, PERSONA, [fact()], reservation_id="call:c:one", user_id="c",
                                  now=NOW + timedelta(seconds=91))
    assert character_memory.context_for(db, "p_mara", now=NOW + timedelta(seconds=91))["facts"] == []


def test_reusing_a_reservation_cannot_change_the_detail_it_claimed(db):
    module = api()
    assert module.reserve_details(db, PERSONA, [fact()], reservation_id="call:a:one", user_id="a", now=NOW)
    assert not module.reserve_details(db, PERSONA, [fact("I made mint tea")],
                                      reservation_id="call:a:one", user_id="a", now=NOW)
