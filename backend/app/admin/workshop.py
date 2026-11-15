"""Persistent four-step, single-role authoring. Activation is explicit and atomic."""
from __future__ import annotations

import json
import uuid
from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

from app.v3 import daily_schedules

STEP_FIELDS = {1: ('nickname','occupation','timezone','birthday','language','gender','country','city','age','avatar_seed','avatar_style','avatar_options'),
               2: ('bio','personality','interests'), 3: ('speech_dna','voice_id','fish_voice_id')}


def ensure_schema(db):
    with db._lock, db.conn:
        db.conn.execute("CREATE TABLE IF NOT EXISTS workshop_drafts(id TEXT PRIMARY KEY, persona_id TEXT NOT NULL DEFAULT '', step INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 0, preview_revision INTEGER NOT NULL DEFAULT -1, status TEXT NOT NULL DEFAULT 'draft', updated_at TEXT NOT NULL)")
        draft_columns = {row[1] for row in db.conn.execute('PRAGMA table_info(workshop_drafts)')}
        if 'preview' not in draft_columns:
            db.conn.execute("ALTER TABLE workshop_drafts ADD COLUMN preview TEXT NOT NULL DEFAULT '{}'")
        columns = {row[1] for row in db.conn.execute('PRAGMA table_info(personas)')}
        if columns and 'birthday' not in columns:
            db.conn.execute("ALTER TABLE personas ADD COLUMN birthday TEXT NOT NULL DEFAULT ''")
    daily_schedules.ensure_schema(db)


def get(db, did):
    ensure_schema(db)
    with db._lock:
        row = db.conn.execute('SELECT * FROM workshop_drafts WHERE id=?',(did,)).fetchone()
    if not row:
        raise ValueError('draft_not_found')
    value = dict(row)
    value['payload'] = json.loads(value['payload'])
    value['preview'] = json.loads(value['preview'])
    return value


def list_drafts(db):
    ensure_schema(db)
    with db._lock:
        ids = [r[0] for r in db.conn.execute("SELECT id FROM workshop_drafts WHERE status='draft' ORDER BY updated_at DESC LIMIT 100")]
    return [get(db,did) for did in ids]


def create(db, persona_id=''):
    ensure_schema(db)
    payload = {}
    if persona_id:
        from app.admin import persona_studio
        persona = persona_studio.persona_detail(db,persona_id)
        if not persona:
            raise ValueError('persona_not_found')
        payload = {key:persona.get(key) for fields in STEP_FIELDS.values() for key in fields if key in persona}
    did = 'wd_'+uuid.uuid4().hex
    with db._lock, db.conn:
        db.conn.execute('INSERT INTO workshop_drafts(id,persona_id,payload,updated_at) VALUES(?,?,?,?)',(did,persona_id,json.dumps(payload,ensure_ascii=False),datetime.now(timezone.utc).isoformat()))
    return get(db,did)


def _validate(step,payload):
    if step == 1:
        for key in ('nickname','occupation','timezone','birthday','language','gender'):
            if not isinstance(payload.get(key),str) or not payload[key].strip():
                raise ValueError(key+'_required')
        try:
            ZoneInfo(payload['timezone'])
        except (ValueError,KeyError):
            raise ValueError('invalid_timezone') from None
        try:
            birthday = date.fromisoformat(payload['birthday'])
            if birthday > date.today():
                raise ValueError()
        except (ValueError,TypeError):
            raise ValueError('invalid_birthday') from None
    if step == 2:
        if not str(payload.get('bio') or '').strip() or not str(payload.get('personality') or '').strip():
            raise ValueError('bio_and_personality_required')
        if not isinstance(payload.get('interests'),list) or not all(isinstance(x,str) for x in payload['interests']):
            raise ValueError('invalid_interests')
    if step == 3:
        if not isinstance(payload.get('speech_dna'),dict) or not payload['speech_dna']:
            raise ValueError('speech_dna_required')
        if not str(payload.get('fish_voice_id') or payload.get('voice_id') or '').strip():
            raise ValueError('voice_required')


def save_step(db,did,step,values):
    if step not in STEP_FIELDS:
        raise ValueError('invalid_step')
    draft = get(db,did)
    if draft['status'] != 'draft':
        raise ValueError('draft_already_activated')
    if step > draft['step']:
        raise ValueError('complete_previous_step')
    payload = {**draft['payload'],**{key:values[key] for key in STEP_FIELDS[step] if key in values}}
    _validate(step,payload)
    with db._lock, db.conn:
        changed=db.conn.execute("UPDATE workshop_drafts SET payload=?, step=?, revision=revision+1, preview_revision=-1, preview='{}', updated_at=? WHERE id=? AND revision=? AND status='draft'",
                        (json.dumps(payload,ensure_ascii=False),max(draft['step'],step+1),datetime.now(timezone.utc).isoformat(),did,draft['revision'])).rowcount
        if not changed:raise ValueError('draft_changed_retry')
    return get(db,did)


def preview(db,did):
    draft = get(db,did)
    if draft['step'] < 4:
        raise ValueError('complete_previous_step')
    for step in STEP_FIELDS:
        _validate(step,draft['payload'])
    persona = {**draft['payload'],'id':draft['persona_id'] or 'p_workshop_'+draft['id'][3:]}
    day = datetime.now(ZoneInfo(persona['timezone'])).date().isoformat()
    previous = daily_schedules._previous_sleep(db,persona['id'],day)
    entries = daily_schedules.template(persona,day,previous)
    with db._lock, db.conn:
        changed=db.conn.execute('UPDATE workshop_drafts SET preview_revision=revision,preview=? WHERE id=? AND revision=? AND status=\'draft\'',(json.dumps({'local_date':day,'timezone':persona['timezone'],'entries':entries},ensure_ascii=False),did,draft['revision'])).rowcount
        if not changed:raise ValueError('draft_changed_retry')
    return {'draft':get(db,did),'schedule':{'local_date':day,'timezone':persona['timezone'],'entries':entries}}


def activate(db,did,service=None):
    from app.voice.catalog import verified_voice
    from app.admin import persona_studio
    draft = get(db,did)
    if draft['status']=='activated':
        daily_schedules.ensure(db,draft['persona_id'])
        return {'ok':True,'persona_id':draft['persona_id'],'draft':draft}
    if draft['step'] < 4 or draft['preview_revision'] != draft['revision']:
        raise ValueError('preview_required')
    payload = draft['payload']
    local_day = datetime.now(ZoneInfo(payload['timezone'])).date().isoformat()
    if draft['preview'].get('local_date') != local_day:
        raise ValueError('preview_required')
    for step in STEP_FIELDS:
        _validate(step,payload)
    provider,ref = ('fish',str(payload['fish_voice_id'])) if payload.get('fish_voice_id') else ('edge',str(payload.get('voice_id') or ''))
    column = 'fish_voice_id' if provider=='fish' else 'voice_id'
    pid = draft['persona_id'] or 'p_workshop_'+did[3:]
    with db._lock, db.conn:
        # The check and insertion share the DB lock/transaction with activation.
        if not verified_voice(db,provider,ref):
            raise ValueError('voice_not_verified')
        if not db.conn.in_transaction:
            db.conn.execute('BEGIN IMMEDIATE')
        if db.conn.execute(f"SELECT 1 FROM personas WHERE {column}=? AND id<>? AND status='active'",(ref,pid)).fetchone():
            raise ValueError('voice_already_assigned')
        latest = db.conn.execute('SELECT status,revision FROM workshop_drafts WHERE id=?',(did,)).fetchone()
        if latest['status'] == 'activated':
            return {'ok':True,'persona_id':pid,'draft':draft}
        if latest['revision'] != draft['revision']:
            raise ValueError('draft_changed_retry')
        fields = {key:value for key,value in payload.items() if key in {x for values in STEP_FIELDS.values() for x in values}}
        for key in ('interests','speech_dna','avatar_options'):
            if key in fields:
                fields[key]=json.dumps(fields[key],ensure_ascii=False)
        fields.update(status='active',lifecycle='permanent',expires_at='')
        if provider=='fish':
            fields['voice_id']=''
        birthday = date.fromisoformat(payload['birthday'])
        today = date.fromisoformat(local_day)
        fields['age'] = today.year-birthday.year-((today.month,today.day)<(birthday.month,birthday.day))
        if draft['persona_id']:
            if not db.conn.execute('SELECT 1 FROM personas WHERE id=?',(pid,)).fetchone():
                raise ValueError('persona_not_found')
            db.conn.execute('UPDATE personas SET '+','.join(key+'=?' for key in fields)+' WHERE id=?',(*fields.values(),pid))
        else:
            fields.update(id=pid,created_at=datetime.now(timezone.utc).isoformat(),avatar_seed=fields.get('avatar_seed') or 'persona-'+pid,avatar_style=fields.get('avatar_style') or 'avataaars')
            db.conn.execute('INSERT INTO personas('+','.join(fields)+') VALUES('+','.join('?' for _ in fields)+')',list(fields.values()))
        db.conn.execute("UPDATE workshop_drafts SET status='activated',persona_id=? WHERE id=?",(pid,did))
    daily_schedules.ensure(db,pid,local_day,entries=draft['preview']['entries'],source='workshop',replace_future=True)
    persona_studio._sync_friend_rows(db,persona_studio.persona_detail(db,pid) or {},sync_reply_language=True)
    persona_studio.invalidate(service)
    return {'ok':True,'persona_id':pid,'draft':get(db,did)}
