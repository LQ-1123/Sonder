from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor

import pytest

from app.v2.db import DB
from app.v3.schema import ensure_schema
from app.v3 import publisher


@pytest.fixture
def db(tmp_path):
    value = DB(str(tmp_path / 'publisher.db'))
    value.init()
    ensure_schema(value, seed=True)
    with value._lock, value.conn:
        value.conn.execute('DELETE FROM persona_posts')
        value.conn.execute("UPDATE personas SET timezone='Asia/Shanghai',status='active'")
    yield value
    value.close()


def test_shared_sources_reserve_two_local_slots_and_four_hours(db):
    pid = db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    now = datetime(2026, 11, 15, 1, tzinfo=timezone.utc)
    def draft(index):
        return publisher.enqueue(db, persona_id=pid, content=f'An actual observation {index}',
                                 source_type=['manual', 'life', 'world'][index % 3],
                                 source_event_id=f'source:{index}', now=now)
    with ThreadPoolExecutor(max_workers=4) as pool:
        rows = list(pool.map(draft, range(6)))
    slots = sorted(datetime.fromisoformat(row['publish_at']) for row in rows if row['status'] == 'queued')
    assert all(b-a >= timedelta(hours=4) for a,b in zip(slots,slots[1:]))
    days = [stamp.astimezone(publisher.zone_for(db, pid)).date() for stamp in slots]
    assert max(days.count(day) for day in days) <= 2


def test_actual_legacy_post_and_manual_now_share_cap_and_late_tick_does_not_burst(db):
    pid = db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    now = datetime(2026, 11, 15, 1, tzinfo=timezone.utc)
    first = publisher.enqueue(db, persona_id=pid, content='A grounded morning.', now=now)
    assert publisher.publish_one(db, first['id'], now=now)['published']
    second = publisher.enqueue(db, persona_id=pid, content='A grounded afternoon.', now=now)
    assert not publisher.publish_one(db, second['id'], now=now, request_now=True)['published']
    third = publisher.enqueue(db, persona_id=pid, content='The next thing.', now=now)
    later = now+timedelta(hours=10)
    publisher.tick(db, now=later)
    stamps = [datetime.fromisoformat(row[0]) for row in db.conn.execute('SELECT published_at FROM persona_posts WHERE persona_id=? ORDER BY published_at', (pid,))]
    assert len(stamps) == 2 and stamps[1]-stamps[0] >= timedelta(hours=4)
    assert publisher.get(db, third['id'])['status'] == 'queued'


def test_world_requires_authorized_media_and_revision_revalidation(db):
    from app.v3 import world_events
    pid = db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    now = datetime(2026, 11, 15, 1, tzinfo=timezone.utc)
    event = world_events.save_event(db, dict(title='Public result', description='A verified result.', tags=['science'],
        start_at='2026-11-14T01:00Z', end_at='2026-11-14T02:00Z', timezone='UTC'))
    queue = publisher.enqueue(db, persona_id=pid, content='I read the result.', source_type='world',
        source_event_id=event['id'], source_version=str(event['revision']), payload={'world_event_id':event['id']}, now=now)
    assert queue['status'] == 'waiting_media'
    assert not publisher.publish_one(db, queue['id'], now=now)['published']
    world_events.save_event(db, {'description':'The report was corrected.'}, event_id=event['id'])
    publisher.tick(db, now=now)
    assert publisher.get(db, queue['id'])['status'] == 'cancelled'


def test_idempotency_and_failed_delivery_do_not_commit_facts(db, monkeypatch):
    from app.v3.quality_engine import GenerationResult
    pid = db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    now = datetime(2026, 11, 15, 1, tzinfo=timezone.utc)
    first = publisher.enqueue(db, persona_id=pid, content='Tea is on the table.', source_event_id='one', now=now)
    same = publisher.enqueue(db, persona_id=pid, content='Another losing candidate.', source_event_id='one', now=now)
    assert first['id'] == same['id']
    from app.v3 import social_writing
    def fail(*args, **kwargs): raise ValueError('facts changed')
    monkeypatch.setattr(social_writing, 'commit_public_details', fail)
    publisher.edit(db, first['id'], {'payload':{'generation':{'status':'accepted','text':first['content'],'proposed_facts':[]}}}, now=now)
    result = publisher.publish_one(db, first['id'], now=now)
    assert not result['published']
    assert db.conn.execute('SELECT COUNT(*) FROM persona_posts').fetchone()[0] == 0
    assert publisher.get(db, first['id'])['status'] == 'failed'


def test_reservations_serialize_across_database_connections_and_count_legacy_history(db):
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    now=datetime(2026,11,15,1,tzinfo=timezone.utc)
    # A legacy publication with no queue entry consumes one of today's slots.
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO persona_posts(id,persona_id,content,created_at,published_at) VALUES('legacy',?,'A past observation.',?,?)",(pid,(now-timedelta(hours=5)).isoformat(),(now-timedelta(hours=5)).isoformat()))
    publisher.ensure(db)
    other=DB(db.path);other.init();publisher.ensure(other)
    try:
        def enqueue(index):
            owner=db if index%2==0 else other
            return publisher.enqueue(owner,persona_id=pid,content=f'Observation {index}',source_event_id=f'cross:{index}',now=now)
        with ThreadPoolExecutor(max_workers=4) as pool:rows=list(pool.map(enqueue,range(4)))
        slots=sorted(publisher.utc(row['publish_at']) for row in rows)
        assert all(b-a>=timedelta(hours=4) for a,b in zip(slots,slots[1:]))
        zone=publisher.zone_for(db,pid)
        today=now.astimezone(zone).date()
        assert sum(slot.astimezone(zone).date()==today for slot in slots)==1
        assert db.conn.execute("SELECT content FROM persona_posts WHERE id='legacy'").fetchone()[0]=='A past observation.'
    finally:other.close()


def test_manual_future_world_source_holds_until_start_and_cancellation_invalidates(db):
    from app.v3 import world_events
    now=datetime(2026,11,15,1,tzinfo=timezone.utc)
    pid=db.conn.execute('SELECT id FROM personas LIMIT 1').fetchone()[0]
    event=world_events.save_event(db,dict(title='Upcoming public report',description='A release is scheduled.',tags=['science'],timezone='UTC',
        start_at=(now+timedelta(hours=3)).isoformat(),end_at=(now+timedelta(hours=4)).isoformat()))
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO media_library(external_id,source,path,title,tags,license,author,source_url,fetched_at) VALUES('licensed','test','/media/world.jpg','World','[]','CC-BY','Author','https://example.org/image',?)",(now.isoformat(),))
    queued=publisher.enqueue(db,persona_id=pid,content='I am waiting for the public report.',source_event_id=event['id'],media=['/media/world.jpg'],now=now)
    assert publisher.utc(queued['publish_at'])>=now+timedelta(hours=3)
    assert not publisher.publish_one(db,queued['id'],now=now,request_now=True)['published']
    world_events.save_event(db,{'status':'cancelled'},event_id=event['id'])
    publisher.tick(db,now=now)
    assert publisher.get(db,queued['id'])['status']=='cancelled'
