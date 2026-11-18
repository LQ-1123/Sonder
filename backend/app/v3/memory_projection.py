"""Closed-vocabulary admin memory, grounded only in a newly extracted friend turn.

Never backfill from global fact_sheet or legacy episodes. Raw phrases and source
IDs are not stored: only broad labels and a non-reversible provenance digest.
"""
from __future__ import annotations
import hashlib
import json
import re
import time
from typing import Any

VERSION = 'friend-categories-v1'
VOCAB = {
    'interests': {
        '音乐': r'\bmusic\b|\bguitar\b|音乐|吉他',
        '阅读': r'\breading\b|\bbooks?\b|读书|阅读',
        '电影': r'\bmovies?\b|\bfilms?\b|电影',
        '运动': r'\bhiking\b|\bsports?\b|\bworkout\b|运动|健身|跑步',
        '旅行': r'\btravel\b|\btrip\b|旅行|旅游',
        '编程': r'\bcoding\b|\bprogramming\b|\bpython\b|编程|写代码',
        '美食': r'\bcooking\b|\bfood\b|烹饪|美食',
        '游戏': r'\bgaming\b|\bgames?\b|游戏',
    },
    'learning': {
        '时态练习': r'\btense\b|时态|过去式',
        '发音练习': r'\bpronunciation\b|发音',
        '听力练习': r'\blistening\b|听力',
        '词汇练习': r'\bvocabulary\b|词汇',
        '口语练习': r'\bspeaking\b|\bfluency\b|口语|流利度',
        '语法练习': r'\bgrammar\b|语法',
    },
    'follow_up': {
        '学习进展': r'\bexam\b|\bcourse\b|考试|课程|学习',
        '工作进展': r'\binterview\b|\bproject\b|面试|项目',
        '旅行进展': r'\btrip\b|\btravel\b|旅行|旅游',
    },
}


def ensure_schema(db: Any) -> None:
    with db._lock, db.conn:
        db.conn.execute('CREATE TABLE IF NOT EXISTS admin_memory_projections ('
                        'user_id TEXT NOT NULL,friend_id TEXT NOT NULL,version TEXT NOT NULL,'
                        'categories TEXT NOT NULL,provenance_digest TEXT NOT NULL,updated_at REAL NOT NULL,'
                        'PRIMARY KEY(user_id,friend_id))')
        db.conn.execute('CREATE TABLE IF NOT EXISTS admin_memory_projection_resets ('
                        'user_id TEXT NOT NULL,friend_id TEXT NOT NULL,message_cutoff INTEGER NOT NULL,'
                        'PRIMARY KEY(user_id,friend_id))')
        db.conn.execute('CREATE TRIGGER IF NOT EXISTS clear_friend_admin_projection AFTER DELETE ON friends BEGIN '
                        'DELETE FROM admin_memory_projections WHERE friend_id=OLD.id; '
                        'DELETE FROM admin_memory_projection_resets WHERE friend_id=OLD.id; END')
    from app.v3.account_deletion import ensure_schema as fences
    fences(db)


def capture(db: Any, friend_id: str, fact_delta: dict, episodes: list,
            loops: list, recent: list[dict]) -> None:
    ensure_schema(db)
    from app.v3.account_deletion import is_deleted
    with db._lock:
        friend = db.conn.execute('SELECT owner_user_id FROM friends WHERE id=?',(friend_id,)).fetchone()
    if not friend or not friend[0] or friend[0]=='local' or is_deleted(db,friend[0]):
        return
    source=[]
    with db._lock:
        for message in recent:
            if not isinstance(message,dict) or message.get('sender')!='user' or not message.get('id'):
                continue
            if message.get('friend_id',friend_id)!=friend_id:
                continue
            row=db.conn.execute("SELECT id,transcript FROM messages WHERE id=? AND friend_id=? AND sender='user' AND msg_type<>'call_summary' "
                                'AND rowid>COALESCE((SELECT message_cutoff FROM admin_memory_projection_resets WHERE friend_id=?),0)',
                                (message['id'],friend_id,friend_id)).fetchone()
            if row:
                source.append(dict(row))
    if not source:
        return
    grounded = '\n'.join(str(m.get('transcript') or '') for m in source)
    candidates = {
        'interests': json.dumps(fact_delta.get('interests',[]),ensure_ascii=False)+' '+json.dumps(episodes,ensure_ascii=False),
        'learning': json.dumps(fact_delta.get('language_profile',{}).get('weaknesses',[]),ensure_ascii=False),
        'follow_up': json.dumps(loops,ensure_ascii=False),
    }
    labels = {group:[label for label,pattern in options.items()
                     if re.search(pattern,candidates[group],re.I) and re.search(pattern,grounded,re.I)]
              for group,options in VOCAB.items()}
    if not any(labels.values()):
        return
    digest = hashlib.sha256((friend_id+'\n'+'\n'.join(str(m['id']) for m in source)).encode()).hexdigest()
    with db._lock,db.conn:
        # Recheck the generation fence under the same lock as the write: a user
        # clear can race the category computation above.
        cutoff=db.conn.execute('SELECT message_cutoff FROM admin_memory_projection_resets WHERE friend_id=?',(friend_id,)).fetchone()
        if cutoff:
            ids=[s['id'] for s in source]
            surviving=db.conn.execute(f"SELECT COUNT(*) FROM messages WHERE id IN ({','.join('?' for _ in ids)}) AND rowid>?",(*ids,cutoff[0])).fetchone()[0]
            if surviving!=len(ids):return
        # Merge only already-safe labels in this version; no legacy memory read.
        row=db.conn.execute('SELECT categories FROM admin_memory_projections WHERE user_id=? AND friend_id=? AND version=?',
                            (friend[0],friend_id,VERSION)).fetchone()
        old=json.loads(row[0]) if row else {}
        merged={group:[label for label in options if label in labels[group] or label in old.get(group,[])]
                for group,options in VOCAB.items()}
        db.conn.execute('INSERT OR REPLACE INTO admin_memory_projections VALUES(?,?,?,?,?,?)',
                        (friend[0],friend_id,VERSION,json.dumps(merged,ensure_ascii=False),digest,time.time()))


def clear_friend(db: Any,friend_id: str) -> None:
    """Invalidate projections and fence every extraction admitted before clear."""
    ensure_schema(db)
    with db._lock,db.conn:
        friend=db.conn.execute('SELECT owner_user_id FROM friends WHERE id=?',(friend_id,)).fetchone()
        if not friend:return
        cutoff=db.conn.execute('SELECT COALESCE(MAX(rowid),0) FROM messages WHERE friend_id=?',(friend_id,)).fetchone()[0]
        db.conn.execute('DELETE FROM admin_memory_projections WHERE friend_id=?',(friend_id,))
        db.conn.execute('INSERT OR REPLACE INTO admin_memory_projection_resets VALUES(?,?,?)',(friend[0],friend_id,cutoff))


def clear_user(db: Any,user_id: str) -> None:
    ensure_schema(db)
    with db._lock:
        friends=[r[0] for r in db.conn.execute('SELECT id FROM friends WHERE owner_user_id=?',(user_id,))]
        for fid in friends:clear_friend(db,fid)


def for_user(db: Any, user_id: str) -> list[dict]:
    ensure_schema(db)
    with db._lock:
        rows=db.conn.execute('SELECT p.friend_id,p.categories,p.updated_at,f.name FROM admin_memory_projections p '
                             'JOIN friends f ON f.id=p.friend_id AND f.owner_user_id=p.user_id '
                             'WHERE p.user_id=? AND p.version=? ORDER BY p.updated_at DESC',(user_id,VERSION)).fetchall()
    return [{'friend_id':r[0],'friend_name':r[3],'version':VERSION,'updated_at':r[2],
             **{group:[label for label in options if label in json.loads(r[1]).get(group,[])]
                for group,options in VOCAB.items()}} for r in rows]
