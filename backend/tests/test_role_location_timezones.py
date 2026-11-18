from datetime import datetime,timezone
import json
import pytest
from app.v2.db import DB
from app.v3.schema import ensure_schema

@pytest.fixture
def db(tmp_path):
    value=DB(str(tmp_path/'zones.db'));value.init();ensure_schema(value,seed=False)
    yield value
    value.close()

def test_city_timezone_follows_residence_not_nationality_and_does_not_guess_multi_zone_country():
    from app.v3.role_locations import location_timezone
    assert location_timezone('Osaka','United Kingdom')=='Asia/Tokyo'
    assert location_timezone('Sydney','United States')=='Australia/Sydney'
    assert location_timezone('Austin','United States')=='America/Chicago'
    assert location_timezone('Curitiba','Brazil')=='America/Sao_Paulo'
    assert location_timezone('Leipzig','Germany')=='Europe/Berlin'
    assert location_timezone('Cork','Ireland')=='Europe/Dublin'
    assert location_timezone('大阪','英国')=='Asia/Tokyo'
    assert location_timezone('Unknown town','United States') is None

def test_daily_plan_uses_city_when_legacy_timezone_is_default_utc(db):
    from app.v3 import daily_schedules as schedules
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,city,country,timezone,occupation) VALUES('osaka','O','Osaka','Japan','UTC','English teacher')")
    result=schedules.ensure(db,'osaka','2026-11-16')
    assert result['timezone']=='Asia/Tokyo'
    entry=next(entry for entry in result['entries'] if entry['kind']=='work')
    assert datetime.fromisoformat(entry['start_at']).astimezone(timezone.utc).hour==0
    assert entry['title']!='English teacher'

def test_repair_updates_public_role_friend_and_today_plan_preserves_history_and_manual_times(db):
    from app.v3 import daily_schedules as schedules
    from app.v3.role_locations import repair_legacy_timezones
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,city,country,timezone) VALUES('sydney','S','Sydney','Australia','UTC')")
    friend=db.create_friend({'name':'S','persona_id':'sydney','timezone':'UTC'})
    schedules.ensure_schema(db)
    entries=[{'kind':'work','title':'Prepare the cafe','start_at':'2026-11-16T09:00:00+00:00','end_at':'2026-11-16T18:00:00+00:00'}]
    with db._lock,db.conn:
        for day in ['2026-11-15','2026-11-16']:
            db.conn.execute('INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at) VALUES(?,?,?,?,?,?)',('sydney',day,'UTC',json.dumps(entries),'workshop','2026-11-16T00:00:00Z'))
    now=datetime(2026,11,16,1,tzinfo=timezone.utc)
    result=repair_legacy_timezones(db,now=now)
    assert result['updated']==1
    assert db.get_friend(friend['id'])['timezone']=='Australia/Sydney'
    today=schedules._existing(db,'sydney','2026-11-16')
    assert today['timezone']=='Australia/Sydney'
    manual=next(entry for entry in today['entries'] if entry['title']=='Prepare the cafe')
    assert datetime.fromisoformat(manual['start_at']).astimezone(timezone.utc).hour==22
    assert schedules._existing(db,'sydney','2026-11-15')['timezone']=='UTC'
    assert repair_legacy_timezones(db,now=now)['updated']==0

def test_workshop_identity_derives_timezone_from_city_before_validation(db):
    from app.admin import workshop
    draft=workshop.create(db)
    result=workshop.save_step(db,draft['id'],1,{'nickname':'Mina','occupation':'Teacher','city':'Osaka','country':'United Kingdom','timezone':'UTC','birthday':'1997-06-12','language':'en','gender':'female'})
    assert result['payload']['timezone']=='Asia/Tokyo'

def test_known_city_respects_dst_and_preserves_existing_explicit_region():
    from app.v3.role_locations import effective_timezone
    from app.v3.daily_schedules import local_time
    assert effective_timezone({'city':'London','timezone':'UTC'})=='Europe/London'
    assert local_time('2026-07-01','09:00','Europe/London').hour==8
    assert local_time('2026-12-01','09:00','Europe/London').hour==9
    assert effective_timezone({'city':'London','timezone':'America/New_York'})=='America/New_York'

def test_repair_invalidates_legacy_draft_preview_and_does_not_touch_user_text(db):
    from app.admin import workshop
    from app.v3.role_locations import repair_legacy_timezones
    draft=workshop.create(db)
    with db._lock,db.conn:
        db.conn.execute('UPDATE workshop_drafts SET payload=?,preview_revision=0,preview=? WHERE id=?',
                        (json.dumps({'nickname':'Keep name','city':'Osaka','country':'Japan','timezone':'UTC'}),'{"local_date":"2026-11-16"}',draft['id']))
    repair_legacy_timezones(db,now=datetime(2026,11,16,1,tzinfo=timezone.utc))
    result=workshop.get(db,draft['id'])
    assert result['payload']['timezone']=='Asia/Tokyo'
    assert result['payload']['nickname']=='Keep name'
    assert result['preview_revision']==-1 and result['revision']==1

@pytest.mark.parametrize('old',['','Mars/Invalid'])
def test_repair_also_rebases_fallback_utc_rows_when_original_role_timezone_was_invalid(db,old):
    from app.v3 import daily_schedules as schedules
    from app.v3.role_locations import repair_legacy_timezones
    schedules.ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute("INSERT INTO personas(id,nickname,city,country,timezone) VALUES('osaka','O','Osaka','Japan',?)",(old,))
        entries=[{'kind':'work','title':'Art class','start_at':'2026-11-16T09:00:00+00:00','end_at':'2026-11-16T18:00:00+00:00'}]
        db.conn.execute("INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at) VALUES('osaka','2026-11-16','UTC',?,'workshop','2026-11-16T00:00:00Z')",(json.dumps(entries),))
    repair_legacy_timezones(db,now=datetime(2026,11,16,1,tzinfo=timezone.utc))
    result=schedules.read(db,'osaka',now=datetime(2026,11,16,1,tzinfo=timezone.utc))
    assert result['timezone']=='Asia/Tokyo'
    assert datetime.fromisoformat(next(entry for entry in result['entries'] if entry['title']=='Art class')['start_at']).hour==0

def test_rebased_manual_plan_has_valid_sleep_during_dst_fall_back(db):
    from app.v3 import daily_schedules as schedules
    from app.v3.role_locations import repair_legacy_timezones
    schedules.ensure_schema(db)
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,city,timezone) VALUES('ny','N','New York','UTC')")
    person={'id':'ny','timezone':'UTC'}
    entries=schedules.template(person,'2027-11-07')
    entries[0]['start_at']='2027-11-06T23:00:00+00:00';entries[0]['end_at']='2027-11-07T08:00:00+00:00';entries[1]['start_at']=entries[0]['end_at']
    entries[2]['title']='Custom artwork'
    schedules.validate_entries(person,entries)
    with db._lock,db.conn:db.conn.execute("INSERT INTO role_daily_schedules(persona_id,local_date,timezone,entries,source,generated_at) VALUES('ny','2027-11-07','UTC',?,'workshop','2027-11-07T00:00:00Z')",(json.dumps(entries),))
    repair_legacy_timezones(db,now=datetime(2027,11,7,16,tzinfo=timezone.utc))
    result=schedules._existing(db,'ny','2027-11-07')
    schedules.validate_entries({'id':'ny','timezone':'America/New_York'},result['entries'])
    assert any(entry['title']=='Custom artwork' for entry in result['entries'])

@pytest.mark.parametrize('fail_schedule',[False,True])
@pytest.mark.parametrize('hour',[1,12])
def test_location_change_activation_is_coherent_and_atomic(db,monkeypatch,fail_schedule,hour):
    import sqlite3
    from app.admin import workshop
    from app.v3 import daily_schedules as schedules
    from app.voice.catalog import mark_verified
    class Clock(datetime):
        @classmethod
        def now(cls,tz=None):return datetime(2026,11,16,hour,tzinfo=timezone.utc).astimezone(tz)
    monkeypatch.setattr(workshop,'datetime',Clock)
    monkeypatch.setattr(schedules,'datetime',Clock)
    with db._lock,db.conn:db.conn.execute("INSERT INTO personas(id,nickname,city,country,timezone) VALUES('move','M','London','United Kingdom','Europe/London')")
    schedules.ensure(db,'move','2026-11-16',now=Clock.now(timezone.utc))
    schedules.ensure(db,'move','2026-11-15',now=Clock.now(timezone.utc))
    friend=db.create_friend({'name':'M','persona_id':'move','timezone':'Europe/London'})
    draft=workshop.create(db,'move')
    workshop.save_step(db,draft['id'],1,dict(nickname='M',occupation='Teacher',city='Osaka',country='United Kingdom',timezone='UTC',birthday='1997-06-12',language='en',gender='female'))
    workshop.save_step(db,draft['id'],2,dict(bio='Teacher',personality='Patient',interests=['art']))
    workshop.save_step(db,draft['id'],3,dict(voice_id='en-US-JennyNeural',speech_dna={'verbosity':'short'}))
    mark_verified(db,'edge','en-US-JennyNeural')
    preview=workshop.preview(db,draft['id'])
    if fail_schedule:
        with db._lock,db.conn:db.conn.execute("CREATE TRIGGER reject_plan BEFORE INSERT ON role_daily_schedules BEGIN SELECT RAISE(ABORT,'simulated_plan_failure'); END")
        with pytest.raises(sqlite3.IntegrityError):workshop.activate(db,draft['id'])
        assert workshop.get(db,draft['id'])['status']=='draft'
        assert db.conn.execute("SELECT timezone FROM personas WHERE id='move'").fetchone()[0]=='Europe/London'
        assert db.get_friend(friend['id'])['timezone']=='Europe/London'
    else:
        schedules.validate_entries({'id':'move','timezone':'Asia/Tokyo'},preview['schedule']['entries'])
        workshop.activate(db,draft['id'])
        assert workshop.get(db,draft['id'])['status']=='activated'
        assert schedules._existing(db,'move','2026-11-16')['timezone']=='Asia/Tokyo'
        assert db.get_friend(friend['id'])['timezone']=='Asia/Tokyo'
