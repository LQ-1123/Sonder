"""Capability-gated relationship wake leases and durable, merged reply batches.

Only explicit waking creates a lease. Polls and assistant activity never renew it.
The independent worker uses foreground admission, so maintenance pauses cannot
strand natural-wake replies. Claims survive crashes and recover their membership.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
import uuid
from datetime import datetime, timezone

from app.v3 import daily_schedules
from app.v3.identity import current_user_id, set_current_user, reset_current_user

PROTOCOL = 'sleep-v1'
log = logging.getLogger(__name__)


def enabled(request):
    return os.getenv('SE_SLEEP_CHAT_ENABLED','1').lower() not in ('0','false','off') and request.headers.get('x-chat-protocol', '') == PROTOCOL


def ensure_schema(db):
    with db._lock, db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS sleep_chat_wakes(user_id TEXT NOT NULL,friend_id TEXT NOT NULL,sleep_start TEXT NOT NULL,started REAL NOT NULL,touched REAL NOT NULL,PRIMARY KEY(user_id,friend_id,sleep_start))')
        db.conn.execute("CREATE TABLE IF NOT EXISTS sleep_chat_queue(message_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,friend_id TEXT NOT NULL,batch_id TEXT NOT NULL DEFAULT '',created REAL NOT NULL)")
        db.conn.execute("CREATE TABLE IF NOT EXISTS sleep_chat_batches(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,friend_id TEXT NOT NULL,message_ids TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',lease_until REAL NOT NULL DEFAULT 0,reply_text TEXT NOT NULL DEFAULT '',created REAL NOT NULL)")
        if 'generation' not in {r[1] for r in db.conn.execute('PRAGMA table_info(sleep_chat_batches)')}:
            db.conn.execute("ALTER TABLE sleep_chat_batches ADD COLUMN generation TEXT NOT NULL DEFAULT ''")
        if 'hooks_done' not in {r[1] for r in db.conn.execute('PRAGMA table_info(sleep_chat_batches)')}:
            db.conn.execute('ALTER TABLE sleep_chat_batches ADD COLUMN hooks_done INTEGER NOT NULL DEFAULT 0')
        db.conn.execute('CREATE INDEX IF NOT EXISTS sleep_chat_pending ON sleep_chat_queue(friend_id,batch_id,created)')
        db.conn.execute("CREATE TRIGGER IF NOT EXISTS sleep_chat_friend_cleanup AFTER DELETE ON friends BEGIN DELETE FROM sleep_chat_queue WHERE friend_id=OLD.id; DELETE FROM sleep_chat_batches WHERE friend_id=OLD.id; DELETE FROM sleep_chat_wakes WHERE friend_id=OLD.id; END")
        for table in ('sleep_chat_wakes','sleep_chat_queue','sleep_chat_batches'):
            db.conn.execute(f"CREATE TRIGGER IF NOT EXISTS {table}_live_friend BEFORE INSERT ON {table} WHEN NOT EXISTS(SELECT 1 FROM friends WHERE id=NEW.friend_id AND owner_user_id=NEW.user_id) BEGIN SELECT RAISE(ABORT,'friend_deleted'); END")
    from app.v3.account_deletion import ensure_schema as fences
    fences(db)


def status(db, friend, *, now=None):
    ensure_schema(db)
    now = now or datetime.now(timezone.utc)
    if os.getenv('SE_SLEEP_CHAT_ENABLED','1').lower() in ('0','false','off'):
        return {'state':'awake','next_wake_at':None,'wake_until':None}
    pid = friend.get('persona_id')
    current = daily_schedules.get_current(db,pid,now=now) if pid else None
    result={'state':'awake','next_wake_at':None,'wake_until':None}
    if not current or current['kind'] != 'sleep':
        return result
    owner=str(friend.get('owner_user_id') or current_user_id())
    with db._lock:
        row=db.conn.execute('SELECT started,touched FROM sleep_chat_wakes WHERE user_id=? AND friend_id=? AND sleep_start=?',(owner,friend['id'],current['start_at'])).fetchone()
    end=datetime.fromisoformat(current['end_at']).timestamp()
    until=min(row['started']+7200,row['touched']+1800,end) if row else 0
    return {'state':'awake' if now.timestamp()<until else 'waiting_sleep','next_wake_at':current['end_at'],
            'wake_until':datetime.fromtimestamp(until,timezone.utc).isoformat() if until else None,
            'sleep_start':current['start_at']}


def wake(db,friend,*,now=None):
    now=now or datetime.now(timezone.utc)
    state=status(db,friend,now=now)
    if state.get('sleep_start'):
        owner=str(friend.get('owner_user_id') or current_user_id())
        with db._lock,db.conn:
            # A second explicit wake in the same interval cannot reset the 2h cap.
            db.conn.execute('INSERT INTO sleep_chat_wakes VALUES(?,?,?,?,?) ON CONFLICT(user_id,friend_id,sleep_start) DO UPDATE SET touched=excluded.touched',
                (owner,friend['id'],state['sleep_start'],now.timestamp(),now.timestamp()))
    return status(db,friend,now=now)


def touch(db,friend,*,now=None):
    now=now or datetime.now(timezone.utc)
    state=status(db,friend,now=now)
    if state['state']=='awake' and state.get('sleep_start'):
        with db._lock,db.conn:
            db.conn.execute('UPDATE sleep_chat_wakes SET touched=? WHERE user_id=? AND friend_id=? AND sleep_start=?',
                (now.timestamp(),friend.get('owner_user_id') or current_user_id(),friend['id'],state['sleep_start']))
    return status(db,friend,now=now)


def enqueue(db,friend,message):
    ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute('INSERT OR IGNORE INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',
            (message['id'],friend.get('owner_user_id') or current_user_id(),friend['id'],time.time()))


def record(db,friend,text,*,client_message_id,msg_type='text',audio_path=None,image_path='',duration_ms=0,context=None):
    if not client_message_id:
        raise ValueError('client_message_id_required')
    ensure_schema(db)
    owner=friend.get('owner_user_id') or current_user_id()
    with db._lock,db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        existing=db.conn.execute('SELECT * FROM messages WHERE friend_id=? AND client_message_id=?',(friend['id'],client_message_id)).fetchone()
        if existing:
            linked=db.conn.execute("SELECT 1 FROM messages WHERE friend_id=? AND sender='friend' AND reply_to_message_id=?",(friend['id'],existing['id'])).fetchone()
            if not linked:
                db.conn.execute('INSERT OR IGNORE INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',(existing['id'],owner,friend['id'],time.time()))
            return db._row_to_dict(existing,'messages')
        mid=uuid.uuid4().hex
        db.conn.execute("INSERT INTO messages(id,friend_id,sender,transcript,msg_type,audio_path,image_path,duration_ms,context,client_message_id,is_read,created_at) VALUES(?,?,'user',?,?,?,?,?,?,?,1,?)",
            (mid,friend['id'],text,msg_type,audio_path,image_path,duration_ms,context,client_message_id,datetime.now(timezone.utc).isoformat()))
        db.conn.execute('INSERT INTO sleep_chat_queue(message_id,user_id,friend_id,created) VALUES(?,?,?,?)',(mid,owner,friend['id'],time.time()))
        db.conn.execute('UPDATE friends SET last_interaction_at=? WHERE id=?',(datetime.now(timezone.utc).isoformat(),friend['id']))
        from app.v2.social import closeness_level
        turns=db.count_turns(friend['id'])
        db.conn.execute('UPDATE friends SET total_turns=?,closeness_level=? WHERE id=?',(turns,closeness_level(turns),friend['id']))
        return db._row_to_dict(db.conn.execute('SELECT * FROM messages WHERE id=?',(mid,)).fetchone(),'messages')


def claim(db,friend):
    ensure_schema(db)
    with db._lock,db.conn:
        db.conn.execute('BEGIN IMMEDIATE')
        row=db.conn.execute("SELECT * FROM sleep_chat_batches WHERE friend_id=? AND state<>'done' ORDER BY created LIMIT 1",(friend['id'],)).fetchone()
        if row:
            if row['lease_until']>time.time():return None
            batch=dict(row)
        else:
            ids=[r[0] for r in db.conn.execute("SELECT message_id FROM sleep_chat_queue WHERE friend_id=? AND batch_id='' ORDER BY created,message_id LIMIT 20",(friend['id'],))]
            if not ids:return None
            batch={'id':'sb_'+uuid.uuid4().hex,'user_id':friend.get('owner_user_id') or current_user_id(),'friend_id':friend['id'],'message_ids':json.dumps(ids),'reply_text':'','generation':''}
            db.conn.execute('INSERT INTO sleep_chat_batches(id,user_id,friend_id,message_ids,created) VALUES(?,?,?,?,?)',
                (batch['id'],batch['user_id'],batch['friend_id'],batch['message_ids'],time.time()))
            db.conn.executemany('UPDATE sleep_chat_queue SET batch_id=? WHERE message_id=?',[(batch['id'],mid) for mid in ids])
        db.conn.execute("UPDATE sleep_chat_batches SET state='processing',lease_until=? WHERE id=?",(time.time()+300,batch['id']))
        batch['message_ids']=json.loads(batch['message_ids'])
        return batch


def release(db,bid):
    with db._lock,db.conn:
        db.conn.execute("UPDATE sleep_chat_batches SET state='pending',lease_until=0 WHERE id=? AND state<>'done'",(bid,))


def complete(db,bid):
    with db._lock,db.conn:
        db.conn.execute("UPDATE sleep_chat_batches SET state='done',lease_until=0,reply_text='',generation='' WHERE id=?",(bid,))


def pending(db,friend):
    ensure_schema(db)
    with db._lock:
        return bool(db.conn.execute("SELECT 1 FROM sleep_chat_queue q LEFT JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.friend_id=? AND (q.batch_id='' OR b.state<>'done') LIMIT 1",(friend['id'],)).fetchone())


async def drain(chat,friend,*,admitted=False):
    """One admitted batch; persisted reply linkage repairs post-delivery crashes."""
    db=chat.db
    if not admitted and status(db,friend)['state']=='waiting_sleep':return []
    batch=await asyncio.to_thread(claim,db,friend)
    if not batch:return []
    try:
        messages=[await asyncio.to_thread(db.get_message,mid) for mid in batch['message_ids']]
        messages=[m for m in messages if m]
        if not messages:
            await asyncio.to_thread(complete,db,batch['id']);return []
        anchor=messages[-1]
        friend=await asyncio.to_thread(db.get_friend,friend['id'])
        existing=await asyncio.to_thread(db.get_message_by_client_id,friend['id'],'sleep-reply:'+batch['id'])
        replies=[existing] if existing else []
        if not replies:
            text='\n'.join(m.get('transcript','') for m in messages)
            with db._lock:
                rows=db.conn.execute("SELECT * FROM messages WHERE friend_id=? AND msg_type NOT IN ('ad','call_summary') AND rowid<(SELECT rowid FROM messages WHERE id=?) ORDER BY rowid DESC LIMIT 30",(friend['id'],messages[0]['id'])).fetchall()
                history=[db._row_to_dict(row,'messages') for row in reversed(rows)]
            reply=batch['reply_text']
            from app.v2.chat_service import _GeneratedReply
            if reply and batch.get('generation'):
                from app.v3.quality_engine import GenerationResult
                payload=json.loads(batch['generation'])
                reply=_GeneratedReply(reply,result=GenerationResult(**payload['result']),context=payload['context'])
            if not reply:
                reviews=await asyncio.to_thread(db.pick_review_expressions,2)
                referral=await chat._maybe_refer(friend)
                images=[m for m in messages if m.get('image_path')]
                if images:
                    reply=await chat._llm_reply_with_image(friend,text,history,reviews,[m['image_path'] for m in images])
                else:
                    reply=await chat._llm_reply(friend,text,history,reviews)
                if referral:
                    from app.v2.social import referral_line
                    combined=f"{reply} {referral_line(friend,referral['name'])}".strip()
                    reply=_GeneratedReply(combined,result=reply.result,context=reply.context) if isinstance(reply,_GeneratedReply) else combined
                    await chat._notify_referral(friend,referral)
                with db._lock,db.conn:
                    from dataclasses import asdict
                    generation=json.dumps({'result':asdict(reply.result),'context':{k:reply.context[k] for k in ('persona','persona_id','user_id') if k in reply.context}},default=str,ensure_ascii=False) if isinstance(reply,_GeneratedReply) else ''
                    db.conn.execute('UPDATE sleep_chat_batches SET reply_text=?,generation=? WHERE id=?',(str(reply),generation,batch['id']))
            from app.v2.chat_service import split_emotion
            kwargs={'generation':reply} if isinstance(reply,_GeneratedReply) else {}
            message=await chat.store_friend_voice(friend,*split_emotion(reply),reply_to=anchor['id'],delivery_key='sleep-reply:'+batch['id'],**kwargs)
            await asyncio.to_thread(chat._commit_delivered_reply,reply,message)
            replies=[message]
        # Claim noncritical post-delivery work once. Message progression itself
        # is already transactional at record time, never repeated on recovery.
        with db._lock,db.conn:
            hooks=db.conn.execute('UPDATE sleep_chat_batches SET hooks_done=1 WHERE id=? AND hooks_done=0',(batch['id'],)).rowcount
        if hooks:
            chat._schedule_memory(friend['id'])
            for message in messages:
                chat.spawn_bg(chat._expression_mastery_worker(message.get('transcript','')))
                if os.getenv('SE_CHAT_AUTO_SUGGESTIONS','0').lower() in ('1','true','yes'):
                    from app.v2.chat_service import _language_of
                    chat.spawn_bg(chat._suggestion_worker(message['id'],friend,message.get('transcript',''),_language_of(friend)))
            try:
                await chat._maybe_ad_message(friend,'\n'.join(m.get('transcript','') for m in messages))
            except Exception:log.exception('sleep batch ad skipped')
        await asyncio.to_thread(complete,db,batch['id'])
        return replies
    except BaseException:
        await asyncio.to_thread(release,db,batch['id'])
        raise


def replies_for(db,friend,message_id):
    with db._lock:
        row=db.conn.execute('SELECT b.message_ids FROM sleep_chat_queue q JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.message_id=?',(message_id,)).fetchone()
        anchor=json.loads(row[0])[-1] if row else message_id
        rows=db.conn.execute("SELECT * FROM messages WHERE friend_id=? AND sender='friend' AND reply_to_message_id=? ORDER BY rowid",(friend['id'],anchor)).fetchall()
        return [db._row_to_dict(r,'messages') for r in rows]


async def run_worker(services):
    ensure_schema(services.db)
    cursor=''
    while True:
        try:
            with services.db._lock:
                rows=services.db.conn.execute("SELECT DISTINCT q.user_id,q.friend_id FROM sleep_chat_queue q JOIN friends f ON f.id=q.friend_id AND f.owner_user_id=q.user_id LEFT JOIN sleep_chat_batches b ON b.id=q.batch_id WHERE q.friend_id>? AND (q.batch_id='' OR b.state<>'done') ORDER BY q.friend_id LIMIT 100",(cursor,)).fetchall()
                cursor=rows[-1]['friend_id'] if rows else ''
            for row in rows:
                token=set_current_user(row['user_id'])
                try:
                    friend=await asyncio.to_thread(services.db.get_friend,row['friend_id'])
                    if friend and status(services.db,friend)['state']=='awake':
                        from app.v3 import teen
                        teen.enforce(services.db,row['user_id'],feature='chat')
                        async with services.chat.foreground_turn(row['user_id'],row['friend_id']):
                            await drain(services.chat,friend)
                except asyncio.CancelledError:raise
                except Exception:
                    log.exception('sleep batch will retry')
                finally:reset_current_user(token)
        except asyncio.CancelledError:raise
        except Exception:log.exception('sleep worker tick failed')
        await asyncio.sleep(10)
