"""Durable local-only publisher shared by manual, life and external-world posts.

Provider work finishes before enqueueing. Slot reservation, delivery, source
revalidation and public fact commits use the same SQLite write transaction.
"""
from __future__ import annotations

import json
import math
import hashlib
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

UTC = timezone.utc
ACTIVE = ('queued', 'review', 'waiting_media', 'failed')
DEFAULTS = {'posts_per_local_day': 2, 'minimum_gap_hours': 4, 'auto_publish': True}


def utc(value=None):
    stamp = datetime.fromisoformat(value.replace('Z', '+00:00')) if isinstance(value, str) else value or datetime.now(UTC)
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


def iso(value): return utc(value).isoformat(timespec='seconds')
def dumps(value): return json.dumps(value, ensure_ascii=False, default=str)


@contextmanager
def atomic(db):
    with db._lock:
        outer = db.conn.in_transaction
        if outer:
            db.conn.execute('SAVEPOINT publisher')
        else:
            db.conn.execute('BEGIN IMMEDIATE')
        try:
            yield
            if outer: db.conn.execute('RELEASE publisher')
            else: db.conn.commit()
        except BaseException:
            if outer:
                db.conn.execute('ROLLBACK TO publisher')
                db.conn.execute('RELEASE publisher')
            else: db.conn.rollback()
            raise


def ensure(db):
    with db._lock:
        if getattr(db, '_publisher_ready', False): return
        with db.conn:
            db.conn.execute("CREATE TABLE IF NOT EXISTS post_queue(id TEXT PRIMARY KEY,persona_id TEXT NOT NULL,content TEXT NOT NULL DEFAULT '',media TEXT NOT NULL DEFAULT '[]',source_type TEXT NOT NULL DEFAULT 'manual',source_event_id TEXT NOT NULL DEFAULT '',status TEXT NOT NULL DEFAULT 'queued',publish_at TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT '',published_post_id TEXT NOT NULL DEFAULT '')")
            existing = {r[1] for r in db.conn.execute('PRAGMA table_info(post_queue)')}
            for name, kind in {'source_version':'TEXT','idempotency_key':'TEXT','payload':'TEXT','reason':'TEXT',
                'review_state':'TEXT','attempts':'INTEGER','updated_at':'TEXT','local_date':'TEXT','reserved_at':'TEXT'}.items():
                if name not in existing: db.conn.execute(f'ALTER TABLE post_queue ADD COLUMN {name} {kind}')
            db.conn.execute('CREATE UNIQUE INDEX IF NOT EXISTS uq_post_queue_delivery ON post_queue(persona_id,idempotency_key) WHERE idempotency_key IS NOT NULL')
            db.conn.execute('CREATE TABLE IF NOT EXISTS publisher_config(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)')
        db._publisher_ready = True


def settings(db):
    ensure(db)
    with db._lock: row = db.conn.execute('SELECT value FROM publisher_config WHERE id=1').fetchone()
    return {**DEFAULTS, **(json.loads(row[0]) if row else {})}


def configure(db, values):
    policy = settings(db)
    for key,value in values.items():
        if key == 'posts_per_local_day' and type(value) is int and 1 <= value <= 10: pass
        elif key == 'minimum_gap_hours' and type(value) in (int,float) and math.isfinite(value) and .5 <= value <= 24: pass
        elif key == 'auto_publish' and type(value) is bool: pass
        else: raise ValueError('发布上限为每天1至10条，最短间隔为0.5至24小时，自动发布为布尔值')
        policy[key] = value
    with atomic(db):
        db.conn.execute('INSERT INTO publisher_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', (dumps(policy),))
    return policy


def zone_for(db, persona_id):
    with db._lock:
        row = db.conn.execute('SELECT * FROM personas WHERE id=?', (persona_id,)).fetchone()
    from app.v3.daily_schedules import _zone
    try: return ZoneInfo(_zone(dict(row)) if row else 'Asia/Shanghai')
    except (ValueError, KeyError): return ZoneInfo('Asia/Shanghai')


def _row(row):
    if not row: return None
    item = dict(row)
    for field,default in (('media', []), ('payload', {})):
        try: item[field] = json.loads(item.get(field) or dumps(default))
        except (ValueError, TypeError): item[field] = default
    return item


def get(db, queue_id):
    ensure(db)
    with db._lock: return _row(db.conn.execute('SELECT * FROM post_queue WHERE id=?', (queue_id,)).fetchone())


def _authorized_media(db, row):
    paths = row['media']
    if not isinstance(paths, list) or not paths: return False
    for path in paths:
        if not isinstance(path,str) or not path:return False
        evidence = db.conn.execute("SELECT license,source_url FROM media_library WHERE path=? AND license<>'' AND source_url<>''", (path,)).fetchone()
        if not evidence:return False
    return True


def _needs_media(row):
    return row['source_type']=='world' or bool(row['payload'].get('world_event_id'))


def _source_reason(db, row, moment):
    payload = row['payload']
    person = db.conn.execute('SELECT status FROM personas WHERE id=?', (row['persona_id'],)).fetchone()
    if not person or person[0] != 'active': return 'role_unavailable'
    world_id = payload.get('world_event_id')
    if world_id:
        event = db.conn.execute('SELECT revision,status,starts_at,snapshot,risk_state FROM world_events WHERE id=?',(world_id,)).fetchone()
        if not event or event['status'] != 'active': return 'source_cancelled'
        if str(event['revision']) != str(row.get('source_version') or ''): return 'source_revised'
        current_risk=event['risk_state'] or 'normal'
        # Approval is specific to the source condition the operator reviewed.
        # A missing source cannot authorize delivery even when its cached text
        # and revision still match an older accepted draft.
        if current_risk!='normal' and (current_risk=='source_missing' or payload.get('reviewed_risk_state')!=current_risk):
            return 'review_required:'+current_risk
        captured=payload.get('world_evidence_digest')
        if captured:
            from app.v3.world_events import evidence_digest
            if captured!=evidence_digest(json.loads(event['snapshot'] or '{}')):return 'source_evidence_changed'
        if event['starts_at'] and utc(event['starts_at'])>moment:return 'activity_not_started'
    life_id = payload.get('life_event_id')
    if life_id:
        event = db.conn.execute('SELECT * FROM persona_events WHERE id=?', (life_id,)).fetchone()
        if not event or event['event_status']=='cancelled':return 'source_cancelled'
        if event['event_status']!='completed':return 'activity_not_started'
        if payload.get('source_snapshot') and _life_snapshot(dict(event)) != payload['source_snapshot']: return 'source_revised'
        from app.v3.social_writing import public_event
        if not public_event(dict(event)): return 'source_private'
    if payload.get('local_date') and moment.astimezone(zone_for(db,row['persona_id'])).date().isoformat() != payload['local_date']:
        return 'stale_daily_draft'
    schedule = payload.get('schedule_entry')
    if schedule:
        record=db.conn.execute('SELECT entries FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(row['persona_id'],payload.get('local_date'))).fetchone()
        entries=json.loads(record[0]) if record else []
        if not any(all(entry.get(k) == schedule.get(k) for k in ('start_at','end_at','title','kind')) for entry in entries): return 'schedule_revised'
        if utc(schedule['start_at']) > moment: return 'activity_not_started'
    return ''


def _life_snapshot(event):
    return {key: event.get(key) for key in ('title','description','visibility','public_summary','start_time','end_time','participants','location')}


def _next_slot(db, pid, earliest, *, exclude='', reservations=True):
    """Called inside a write transaction; count legacy actual history as well."""
    policy, zone = settings(db), zone_for(db,pid)
    history = [utc(r[0]) for r in db.conn.execute("SELECT COALESCE(NULLIF(published_at,''),created_at) FROM persona_posts WHERE persona_id=?", (pid,)) if r[0]]
    if reservations:
        history += [utc(r[0]) for r in db.conn.execute("SELECT publish_at FROM post_queue WHERE persona_id=? AND status='queued' AND id<>? AND publish_at<>''", (pid,exclude))]
    gap = timedelta(hours=policy['minimum_gap_hours'])
    candidate = utc(earliest)
    for _ in range(1000):
        day = candidate.astimezone(zone).date()
        if sum(stamp.astimezone(zone).date()==day for stamp in history) >= policy['posts_per_local_day']:
            candidate = datetime.combine(day+timedelta(days=1),datetime.min.time(),zone).astimezone(UTC)
            continue
        conflicts = [stamp for stamp in history if abs(stamp-candidate) < gap]
        if conflicts:
            candidate = max(conflicts)+gap
            continue
        # Proactive publication respects the current public sleep interval.
        from app.v3.daily_schedules import template
        table=db.conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='role_daily_schedules'").fetchone()
        record=db.conn.execute('SELECT entries FROM role_daily_schedules WHERE persona_id=? AND local_date=?',(pid,day.isoformat())).fetchone() if table else None
        entries=json.loads(record[0]) if record else template({'id':pid,'timezone':str(zone)},day.isoformat())
        current=next((entry for entry in entries if utc(entry['start_at'])<=candidate<utc(entry['end_at'])),None)
        if current and current.get('kind') == 'sleep':
            candidate = utc(current['end_at']); continue
        return candidate
    raise ValueError('queue_horizon_exceeded')


def _reserve(db, row, moment, *, earliest=None):
    candidate=max(moment,utc(earliest or row.get('publish_at') or moment))
    world_id=row['payload'].get('world_event_id')
    life_id=row['payload'].get('life_event_id')
    if world_id:
        source=db.conn.execute('SELECT starts_at FROM world_events WHERE id=?',(world_id,)).fetchone()
        if source and source[0]:candidate=max(candidate,utc(source[0]))
    if life_id:
        source=db.conn.execute('SELECT end_time FROM persona_events WHERE id=?',(life_id,)).fetchone()
        if source and source[0]:candidate=max(candidate,utc(source[0]))
    slot = _next_slot(db,row['persona_id'],candidate,exclude=row['id'])
    db.conn.execute("UPDATE post_queue SET status='queued',publish_at=?,reserved_at=?,local_date=?,updated_at=?,reason=? WHERE id=?",
        (iso(slot),iso(moment),slot.astimezone(zone_for(db,row['persona_id'])).date().isoformat(),iso(moment),'scheduled' if slot>moment else '',row['id']))


def enqueue(db, *, persona_id, content, media=None, source_type='manual', source_event_id='',
            source_version='', payload=None, generation=None, publish_at=None, review=False, now=None):
    ensure(db)
    moment, data = utc(now), dict(payload or {})
    # Administrative source links carry the same revision/cancellation contract.
    if source_event_id and not data.get('world_event_id') and not data.get('life_event_id'):
        with db._lock:
            world_table=db.conn.execute("SELECT 1 FROM sqlite_master WHERE name='world_events'").fetchone()
            world=db.conn.execute('SELECT revision FROM world_events WHERE id=?',(source_event_id,)).fetchone() if world_table else None
            life=db.conn.execute('SELECT * FROM persona_events WHERE id=?',(source_event_id,)).fetchone()
        if world:
            data['world_event_id']=source_event_id
            source_version=source_version or str(world['revision'])
        elif life:
            data.update(life_event_id=source_event_id,source_snapshot=_life_snapshot(dict(life)))
    if data.get('life_event_id') and not source_version:
        source_version=hashlib.sha256(dumps(data.get('source_snapshot') or {}).encode()).hexdigest()[:20]
    if data.get('world_event_id') and not data.get('world_evidence_digest'):
        from app.v3.world_events import evidence_digest
        with db._lock:source=db.conn.execute('SELECT snapshot FROM world_events WHERE id=?',(data['world_event_id'],)).fetchone()
        snapshot=data.get('evidence') or (json.loads(source[0] or '{}') if source else {})
        if snapshot.get('sources'):data['world_evidence_digest']=evidence_digest(snapshot)
    if generation is not None:
        from dataclasses import asdict,is_dataclass
        data['generation'] = asdict(generation) if is_dataclass(generation) else {key:getattr(generation,key) for key in ('status','text','proposed_facts','used_fact_ids','reason','trace') if hasattr(generation,key)}
    key = source_type+':'+source_event_id+':'+str(source_version) if source_event_id else 'manual:'+uuid.uuid4().hex
    with atomic(db):
        old = db.conn.execute('SELECT * FROM post_queue WHERE persona_id=? AND idempotency_key=?',(persona_id,key)).fetchone()
        if old: return _row(old)
        qid = 'pq_'+uuid.uuid4().hex[:16]
        policy = settings(db)
        state = 'review' if review or not policy['auto_publish'] else 'queued'
        db.conn.execute('INSERT INTO post_queue(id,persona_id,content,media,source_type,source_event_id,status,publish_at,created_at,published_post_id,source_version,idempotency_key,payload,review_state,attempts,updated_at,reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            (qid,persona_id,content,dumps(media or []),source_type,source_event_id,state,iso(utc(publish_at)) if publish_at else '',iso(moment),'',str(source_version),key,dumps(data),'pending' if state=='review' else 'approved',0,iso(moment),''))
        row = get(db,qid)
        if _needs_media(row) and not _authorized_media(db,row):
            db.conn.execute("UPDATE post_queue SET status='waiting_media',reason='authorized_image_required' WHERE id=?",(qid,))
        elif state == 'queued': _reserve(db,row,moment)
        return get(db,qid)


def edit(db, queue_id, values, *, now=None):
    ensure(db)
    moment = utc(now)
    with atomic(db):
        row = get(db,queue_id)
        if not row or row['status'] in ('published','cancelled'): raise ValueError('queue_not_editable')
        for key in ('content','media','payload','publish_at'):
            if key not in values: continue
            value = values[key]
            if key in ('media','payload'): value = dumps(value)
            if key == 'publish_at' and value: value = iso(utc(value))
            db.conn.execute(f'UPDATE post_queue SET {key}=?,updated_at=? WHERE id=?',(value,iso(moment),queue_id))
        if row['source_type'] != 'manual' and ('content' in values or 'payload' in values):
            # An edited model draft no longer owns proposed facts from its old text.
            data = get(db,queue_id)['payload']; data.pop('generation',None)
            db.conn.execute("UPDATE post_queue SET payload=?,review_state='pending',status='review',reason='edited_requires_review' WHERE id=?",(dumps(data),queue_id))
        row = get(db,queue_id)
        if row['status']=='waiting_media' and _authorized_media(db,row):
            if row.get('review_state')=='pending': db.conn.execute("UPDATE post_queue SET status='review' WHERE id=?",(queue_id,))
            else: _reserve(db,row,moment)
        elif row['status']=='queued': _reserve(db,row,moment)
        return get(db,queue_id)


def action(db, queue_id, operation, *, now=None):
    moment=utc(now)
    with atomic(db):
        row=get(db,queue_id)
        if not row: raise ValueError('queue_not_found')
        if row['status']=='published': return row
        if operation=='cancel': db.conn.execute("UPDATE post_queue SET status='cancelled',reason='operator_cancelled',updated_at=? WHERE id=?",(iso(moment),queue_id))
        elif operation in ('approve','retry'):
            if row['status']=='cancelled': raise ValueError('cancelled_source_requires_new_revision')
            if operation=='approve':
                payload=dict(row['payload'])
                if payload.get('world_event_id'):
                    source=db.conn.execute('SELECT risk_state FROM world_events WHERE id=?',(payload['world_event_id'],)).fetchone()
                    if source:payload['reviewed_risk_state']=source[0] or 'normal'
                db.conn.execute("UPDATE post_queue SET review_state='approved',payload=? WHERE id=?",(dumps(payload),queue_id))
            if _needs_media(row) and not _authorized_media(db,row):
                db.conn.execute("UPDATE post_queue SET status='waiting_media',reason='authorized_image_required' WHERE id=?",(queue_id,))
            elif operation=='retry' and row.get('review_state')=='pending':
                db.conn.execute("UPDATE post_queue SET status='review' WHERE id=?",(queue_id,))
            else: _reserve(db,row,moment,earliest=moment)
        else: raise ValueError('invalid_queue_action')
        return get(db,queue_id)


def publish_one(db, queue_id, *, now=None, request_now=False):
    ensure(db)
    moment = utc(now)
    try:
        with atomic(db):
            row = get(db,queue_id)
            if not row: return {'published':False,'reason':'queue_not_found'}
            if row['status']=='published': return {'published':True,'already':True,'post_id':row['published_post_id']}
            reason = _source_reason(db,row,moment)
            if reason.startswith('review_required:'):
                db.conn.execute("UPDATE post_queue SET status='review',review_state='pending',reason=?,updated_at=? WHERE id=?",(reason,iso(moment),queue_id))
                return {'published':False,'reason':reason}
            if reason and reason != 'activity_not_started':
                db.conn.execute("UPDATE post_queue SET status='cancelled',reason=?,updated_at=? WHERE id=?",(reason,iso(moment),queue_id))
                return {'published':False,'reason':reason}
            if row['status']!='queued' or reason: return {'published':False,'reason':reason or row['status']}
            if _needs_media(row) and not _authorized_media(db,row):
                db.conn.execute("UPDATE post_queue SET status='waiting_media',reason='authorized_image_required' WHERE id=?",(queue_id,))
                return {'published':False,'reason':'waiting_media'}
            earliest = moment if request_now else max(moment,utc(row['publish_at'] or moment))
            slot = _next_slot(db,row['persona_id'],earliest,exclude=queue_id,reservations=True)
            if slot>moment:
                _reserve(db,row,moment,earliest=slot)
                return {'published':False,'reason':'rate_limited','publish_at':get(db,queue_id)['publish_at']}
            if not request_now and row['publish_at'] and utc(row['publish_at'])>moment:
                return {'published':False,'reason':'scheduled','publish_at':row['publish_at']}
            person = dict(db.conn.execute('SELECT * FROM personas WHERE id=?',(row['persona_id'],)).fetchone())
            source_ref = row['source_event_id'] or 'queue:'+queue_id
            existing = db.conn.execute('SELECT id FROM persona_posts WHERE persona_id=? AND source_event_id=?',(row['persona_id'],source_ref)).fetchone()
            if existing:
                post_id=existing[0]
            else:
                post_id='pp_'+uuid.uuid4().hex[:16]
                data=row['payload']; media=row['media']
                db.conn.execute("INSERT INTO persona_posts(id,persona_id,content,media,tags,language,visibility,created_at,published_at,post_kind,post_type,source_event_id,metadata,source_ref,alt_text,expires_at) VALUES(?,?,?,?,?,?,'public',?,?,?,?,?,?,?,?,?)",
                    (post_id,row['persona_id'],row['content'],dumps(media),dumps(data.get('tags',[])),person.get('language') or 'en',iso(moment),iso(moment),data.get('post_kind') or ('life_photo' if media else 'life_text'),'world_event' if row['source_type']=='world' else 'life_event' if row['source_type'] in ('event','life') else 'manual',source_ref,dumps(data),dumps(data.get('source_ref',{})),str(data.get('alt') or '')[:300],str(data.get('expires_at') or '')))
                if data.get('generation'):
                    from app.v3 import social_writing as writing
                    from app.v3.quality_engine import GenerationResult
                    result=GenerationResult(**{k:v for k,v in data['generation'].items() if k in GenerationResult.__dataclass_fields__})
                    from app.v3.character_memory import validate_output_details
                    valid=validate_output_details(db,person,result.proposed_facts,source_text=row['content'])
                    if len(valid)!=len(result.proposed_facts): raise ValueError('public_facts_changed_before_publication')
                    committed=writing.commit_public_details(db,person,result,post_id,row['content'],commit=False)
                    if len(set(committed))!=len(valid): raise ValueError('public_facts_commit_failed')
            db.conn.execute("UPDATE post_queue SET status='published',published_post_id=?,updated_at=?,reason='',attempts=COALESCE(attempts,0)+1 WHERE id=?",(post_id,iso(moment),queue_id))
            if row['payload'].get('world_event_id') and row['payload'].get('world_evidence_key'):
                db.conn.execute("UPDATE world_event_publications SET status='published',post_id=?,reason='',updated_at=? WHERE event_id=? AND persona_id=? AND evidence_key=?",(post_id,iso(moment),row['payload']['world_event_id'],row['persona_id'],row['payload']['world_evidence_key']))
            return {'published':True,'post_id':post_id,'created':not bool(existing)}
    except (ValueError, __import__('sqlite3').Error) as exc:
        with atomic(db): db.conn.execute("UPDATE post_queue SET status='failed',reason=?,attempts=COALESCE(attempts,0)+1,updated_at=? WHERE id=?",(type(exc).__name__+':'+str(exc)[:120],iso(moment),queue_id))
        return {'published':False,'reason':'delivery_failed'}


def tick(db, *, now=None, limit=20):
    ensure(db)
    moment=utc(now)
    with db._lock:
        ids=[r[0] for r in db.conn.execute("SELECT id FROM post_queue WHERE status IN ('queued','waiting_media','review') ORDER BY CASE WHEN status='queued' THEN 0 ELSE 1 END,COALESCE(NULLIF(publish_at,''),created_at),created_at LIMIT ?",(max(1,min(100,limit)),))]
    stats={'published':0,'checked':len(ids)}
    for queue_id in ids:
        result=publish_one(db,queue_id,now=moment)
        if result.get('published') and not result.get('already'): stats['published']+=1
    return stats


def status(db):
    ensure(db)
    with db._lock: counts={r[0]:r[1] for r in db.conn.execute('SELECT status,COUNT(*) FROM post_queue GROUP BY status')}
    return {'settings':settings(db),'counts':counts}
